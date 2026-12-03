/**
 * Endpoint de catálogo de La Sirena para Listapp.
 *
 * Hace de proxy entre la app y el buscador público de VTEX de `sirena.do`:
 * recibe `q`, valida la consulta, filtra la familia del artículo y devuelve
 * todas las presentaciones normalizadas de esa familia (con su imagen). No
 * guarda datos del usuario ni expone la URL interna al cliente.
 *
 * VTEX devuelve como máximo 50 productos por página, así que el backend pide
 * todas las páginas que anuncia la cabecera `resources`. Hay un tope de
 * seguridad de 2000 productos crudos para que una consulta amplia no agote la
 * función; muy por encima de cualquier familia de supermercado.
 *
 * La variable `SIRENA_API_BASE_URL` se configura en Vercel; si falta, se usa
 * el dominio público de La Sirena. El backend nunca bloquea la app: un fallo
 * aquí se traduce en un aviso y el formulario manual sigue disponible.
 */

import type { VercelRequest, VercelResponse } from '@vercel/node';

import {
  hasMoreCatalogPages,
  normalizeQuery,
  pageHasFamilyCategory,
  parseCatalogPage,
  readTotalFromResources,
  singularQueryVariants,
  toCatalogResults,
} from './_catalogCore';

const DEFAULT_BASE_URL = 'https://www.sirena.do';
const SEARCH_PATH = '/api/catalog_system/pub/products/search';
const PAGE_SIZE = 50;
const MAX_PRODUCTS = 2000;
const MAX_PAGE = Math.ceil(MAX_PRODUCTS / PAGE_SIZE) - 1;
const PAGE_CONCURRENCY = 5;
const REQUEST_TIMEOUT_MS = 6000;
// La app corta a los 15 s; el backend responde antes para que el usuario vea
// lo que se alcanzó a cargar en lugar de quedarse sin catálogo.
const TOTAL_DEADLINE_MS = 12000;

interface PageResult {
  items: unknown[];
  total: number | null;
}

export default async function handler(
  request: VercelRequest,
  response: VercelResponse,
): Promise<void> {
  response.setHeader('Access-Control-Allow-Origin', '*');
  response.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (request.method === 'OPTIONS') {
    response.status(204).end();
    return;
  }

  if (request.method !== 'GET') {
    response.setHeader('Allow', 'GET, OPTIONS');
    response.status(405).json({ error: 'method_not_allowed' });
    return;
  }

  const rawQuery = request.query.q;
  const candidate = Array.isArray(rawQuery) ? rawQuery[0] : rawQuery;
  const validation = normalizeQuery(typeof candidate === 'string' ? candidate : '');

  if (!validation.ok) {
    response.setHeader('Cache-Control', 'no-store');
    response.status(400).json({ error: 'invalid_query', reason: validation.reason });
    return;
  }

  const rawPage = request.query.page;
  const pageValue = Array.isArray(rawPage) ? rawPage[0] : rawPage;
  let page: number | null = null;
  if (pageValue !== undefined) {
    const parsed =
      typeof pageValue === 'string' ? parseCatalogPage(pageValue, MAX_PAGE) : null;
    if (parsed === null) {
      response.setHeader('Cache-Control', 'no-store');
      response.status(400).json({ error: 'invalid_page' });
      return;
    }
    page = parsed;
  }

  const baseUrl = (process.env.SIRENA_API_BASE_URL ?? DEFAULT_BASE_URL).replace(
    /\/+$/,
    '',
  );

  // Modo progresivo: una sola página por petición para que la app pinte los
  // primeros resultados sin esperar a toda la familia. Sin `page` se conserva
  // la respuesta completa anterior para no romper clientes ya instalados.
  if (page !== null) {
    // La app reenvía `family=1` cuando la primera página encontró categoría de
    // la familia; así el filtro no se relaja en páginas donde la categoría no
    // aparece y no se cuelan productos de otra familia.
    const familyOnly = request.query.family === '1';
    await respondWithCatalogPage(
      response,
      baseUrl,
      validation.query,
      validation.terms,
      page,
      familyOnly,
    );
    return;
  }

  const deadline = Date.now() + TOTAL_DEADLINE_MS;

  // VTEX no siempre reconoce el plural (`platanos` devuelve 0 y `platano` 8).
  // Se intenta primero la consulta plegada y, solo si no trae nada, sus
  // variantes en singular. Así el caso normal no paga peticiones extra.
  const candidates = [
    validation.query,
    ...singularQueryVariants(validation.query),
  ];
  const products: unknown[] = [];
  let fetched = false;

  for (const candidate of candidates) {
    const page = await fetchAllPages(baseUrl, candidate, deadline);
    if (page === null) {
      continue;
    }
    fetched = true;
    if (page.items.length > 0) {
      products.push(...page.items);
      break;
    }
    if (Date.now() >= deadline) {
      break;
    }
  }

  if (!fetched) {
    response.setHeader('Cache-Control', 'no-store');
    response.status(Date.now() >= deadline ? 504 : 502).json({
      error: Date.now() >= deadline ? 'timeout' : 'upstream_error',
    });
    return;
  }

  const results = toCatalogResults(products, validation.terms);

  // La respuesta es pública y no depende del usuario: se puede cachear en
  // el borde para que abrir varios artículos seguidos no golpee a La Sirena.
  response.setHeader(
    'Cache-Control',
    'public, s-maxage=300, stale-while-revalidate=600',
  );
  response.status(200).json({ query: validation.query, results });
}

async function respondWithCatalogPage(
  response: VercelResponse,
  baseUrl: string,
  query: string,
  fallbackTerms: readonly string[],
  page: number,
  familyOnly: boolean,
): Promise<void> {
  const deadline = Date.now() + REQUEST_TIMEOUT_MS;
  // La página 0 conserva el reintento en singular; las siguientes usan la
  // consulta ya resuelta que envió el cliente.
  const candidates =
    page === 0 ? [query, ...singularQueryVariants(query)] : [query];
  let empty: { candidate: string; items: unknown[]; total: number | null } | null =
    null;

  for (const candidate of candidates) {
    const result = await fetchPage(baseUrl, candidate, page * PAGE_SIZE, deadline);
    if (result === null) {
      continue;
    }

    if (result.items.length === 0) {
      empty ??= { candidate, items: result.items, total: result.total };
      continue;
    }

    // Los términos se recalculan sobre la consulta resuelta: si el plural cayó a
    // singular, el filtro de familia debe usar la misma palabra que VTEX.
    const resolved = normalizeQuery(candidate);
    const terms = resolved.ok ? resolved.terms : fallbackTerms;
    const familyHasCategory =
      page === 0
        ? pageHasFamilyCategory(result.items, terms)
        : familyOnly;

    sendPage(
      response,
      query,
      candidate,
      page,
      result.items,
      result.total,
      terms,
      familyHasCategory,
    );
    return;
  }

  if (empty !== null) {
    sendPage(
      response,
      query,
      empty.candidate,
      page,
      empty.items,
      empty.total,
      fallbackTerms,
      false,
    );
    return;
  }

  response.setHeader('Cache-Control', 'no-store');
  response.status(Date.now() >= deadline ? 504 : 502).json({
    error: Date.now() >= deadline ? 'timeout' : 'upstream_error',
  });
}

function sendPage(
  response: VercelResponse,
  query: string,
  candidate: string,
  page: number,
  items: unknown[],
  total: number | null,
  terms: readonly string[],
  familyHasCategory: boolean,
): void {
  response.setHeader(
    'Cache-Control',
    'public, s-maxage=300, stale-while-revalidate=600',
  );
  response.status(200).json({
    query,
    resolvedQuery: candidate,
    page,
    total,
    familyHasCategory,
    hasMore: hasMoreCatalogPages(
      total,
      page,
      items.length,
      PAGE_SIZE,
      MAX_PRODUCTS,
    ),
    results: toCatalogResults(items, terms, {
      requireCategory: familyHasCategory,
    }),
  });
}

async function fetchAllPages(
  baseUrl: string,
  query: string,
  deadline: number,
): Promise<PageResult | null> {
  const firstPage = await fetchPage(baseUrl, query, 0, deadline);
  if (!firstPage) {
    return null;
  }

  const products: unknown[] = [...firstPage.items];
  const total = firstPage.total;
  const wantedProducts = Math.min(total ?? MAX_PRODUCTS, MAX_PRODUCTS);

  if (total !== null) {
    const pageStarts: number[] = [];
    for (let from = PAGE_SIZE; from < wantedProducts; from += PAGE_SIZE) {
      pageStarts.push(from);
    }
    for (let index = 0; index < pageStarts.length; index += PAGE_CONCURRENCY) {
      const batch = pageStarts.slice(index, index + PAGE_CONCURRENCY);
      const pages = await Promise.all(
        batch.map((from) => fetchPage(baseUrl, query, from, deadline)),
      );
      for (const page of pages) {
        if (page !== null) {
          products.push(...page.items);
        }
      }
    }
  } else {
    // Sin cabecera `resources`: se pagina en orden hasta que una página venga
    // incompleta, se agote el tope o se acabe el tiempo disponible.
    let from = PAGE_SIZE;
    let lastCount = firstPage.items.length;
    while (
      lastCount === PAGE_SIZE &&
      from < wantedProducts &&
      Date.now() < deadline
    ) {
      const page = await fetchPage(baseUrl, query, from, deadline);
      if (page === null) {
        break;
      }
      products.push(...page.items);
      lastCount = page.items.length;
      from += PAGE_SIZE;
    }
  }

  return { items: products, total };
}

async function fetchPage(
  baseUrl: string,
  query: string,
  from: number,
  deadline: number,
): Promise<PageResult | null> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    return null;
  }

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    Math.min(REQUEST_TIMEOUT_MS, remaining),
  );
  const to = from + PAGE_SIZE - 1;
  const url = `${baseUrl}${SEARCH_PATH}?ft=${encodeURIComponent(query)}&_from=${from}&_to=${to}`;

  try {
    const upstream = await fetch(url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Listapp/1.0 (+https://listapp-rose.vercel.app)',
      },
      signal: controller.signal,
    });

    if (!upstream.ok) {
      return null;
    }

    const payload: unknown = await upstream.json();
    if (!Array.isArray(payload)) {
      return null;
    }

    return {
      items: payload,
      total: readTotalFromResources(upstream.headers.get('resources')),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
