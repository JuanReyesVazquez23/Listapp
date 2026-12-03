/**
 * Reglas puras del catálogo, separadas del handler HTTP.
 *
 * Aquí no se lee `process.env` ni se toca `fetch`: la consulta se valida con
 * las mismas reglas que el cliente y la respuesta cruda de VTEX se reduce a la
 * familia del artículo. Al ser funciones puras, las pruebas pueden cubrir el
 * filtro sin levantar un servidor.
 */

export const CATALOG_LIMITS = {
  minQueryLength: 2,
  maxQueryLength: 40,
  maxWords: 5,
  maxPriceCents: 9_999_999,
} as const;

export type CatalogQueryFailure =
  | 'too_short'
  | 'too_long'
  | 'too_many_words'
  | 'invalid_chars'
  | 'no_terms';

export type NormalizedQuery =
  | { ok: true; query: string; terms: string[] }
  | { ok: false; reason: CatalogQueryFailure };

export interface CatalogResult {
  productId: string;
  name: string;
  brand: string | null;
  presentation: string | null;
  priceCents: number;
  imageUrl: string | null;
}

/**
 * Lee el total anunciado por VTEX en la cabecera `resources`
 * (`0-49/297`). Sirve para pedir el resto de páginas en paralelo; si la
 * cabecera falta o está rota, el handler cae a paginar de forma secuencial.
 */
export function readTotalFromResources(header: string | null): number | null {
  if (header === null) {
    return null;
  }
  const match = /\/(\d+)\s*$/.exec(header);
  if (match === null) {
    return null;
  }
  const total = Number(match[1]);
  return Number.isInteger(total) && total >= 0 ? total : null;
}

/**
 * Valida el parámetro `page` del modo progresivo.
 *
 * Devuelve `null` si no es un entero entre 0 y `maxPage`; el handler traduce
 * ese `null` a un 400 para no pedirle a VTEX una página arbitraria.
 */
export function parseCatalogPage(raw: string, maxPage: number): number | null {
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const page = Number(raw);
  return Number.isInteger(page) && page >= 0 && page <= maxPage ? page : null;
}

/**
 * Decide si quedan páginas por pedir en el modo progresivo.
 *
 * Una página corta significa que VTEX llegó al final, aunque la cabecera
 * `resources` anunciara más. Sin esa cabecera se sigue hasta el tope de
 * seguridad. El cálculo es puro para poder probar los bordes.
 */
export function hasMoreCatalogPages(
  total: number | null,
  page: number,
  received: number,
  pageSize: number,
  maxProducts: number,
): boolean {
  if (page < 0 || received < pageSize) {
    return false;
  }
  const nextStart = (page + 1) * pageSize;
  const cap = total === null ? maxProducts : Math.min(total, maxProducts);
  return nextStart < cap;
}

const STOPWORDS = new Set([
  'de',
  'del',
  'la',
  'el',
  'los',
  'las',
  'con',
  'sin',
  'y',
  'para',
  'un',
  'una',
  'unos',
  'unas',
  'al',
  'a',
  'en',
  'por',
]);

const UNIT_WORDS = new Set([
  'kg',
  'kgs',
  'kilogramo',
  'kilogramos',
  'lb',
  'lbs',
  'libra',
  'libras',
  'l',
  'lt',
  'lts',
  'litro',
  'litros',
  'unidad',
  'unidades',
  'und',
  'uds',
  'u',
  'oz',
  'onza',
  'onzas',
]);

const QUANTITY_CONNECTORS = new Set(['de', 'del']);
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const UNSAFE_CHARACTERS = /[^\p{L}\p{N} .-]+/gu;
const NUMBER_TOKEN = /^\d+(?:[.,]\d+)?$/;

/**
 * Normaliza la consulta y extrae los términos que identifican la familia.
 *
 * El cliente ya envía el texto limpio, pero el backend no confía en él: un
 * tercero puede llamar al endpoint directamente. Se aplican los mismos
 * límites y se devuelven los términos significativos, que son los que filtran
 * la respuesta de VTEX. Las cantidades se descartan y el sustantivo que sigue
 * a un conteo se pluraliza (`1 sardina` → `sardinas`).
 */
export function normalizeQuery(raw: string): NormalizedQuery {
  const composed =
    typeof raw.normalize === 'function' ? raw.normalize('NFC') : raw;
  const lowered = composed.trim().toLowerCase();

  if (CONTROL_CHARACTERS.test(lowered)) {
    return { ok: false, reason: 'invalid_chars' };
  }

  const cleaned = lowered
    .replace(UNSAFE_CHARACTERS, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // La búsqueda de La Sirena no pliega todas las tildes y el filtro de familia
  // compara palabras sin diacríticos: se pliega aquí una sola vez para que
  // `plátano` y `platano` recorran exactamente el mismo camino.
  const query = stripAccents(removeQuantities(cleaned));

  if (query.length === 0) {
    return {
      ok: false,
      reason:
        cleaned.length === 0 || /\p{L}/u.test(cleaned) ? 'too_short' : 'no_terms',
    };
  }

  if (query.length < CATALOG_LIMITS.minQueryLength) {
    return { ok: false, reason: 'too_short' };
  }
  if (query.length > CATALOG_LIMITS.maxQueryLength) {
    return { ok: false, reason: 'too_long' };
  }

  const words = query.split(' ');
  if (words.length > CATALOG_LIMITS.maxWords) {
    return { ok: false, reason: 'too_many_words' };
  }

  const terms = words.filter(isSignificantTerm);
  if (terms.length === 0) {
    return { ok: false, reason: 'no_terms' };
  }

  return { ok: true, query, terms };
}

function removeQuantities(cleaned: string): string {
  if (cleaned.length === 0) {
    return '';
  }

  const tokens = cleaned.split(' ');
  const kept: string[] = [];
  let pluralizeNext = false;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];

    if (!NUMBER_TOKEN.test(token)) {
      kept.push(pluralizeNext ? pluralizeSpanish(token) : token);
      pluralizeNext = false;
      continue;
    }

    const next = tokens[index + 1];
    if (next !== undefined && UNIT_WORDS.has(next)) {
      index += 1;
      if (
        tokens[index + 1] !== undefined &&
        QUANTITY_CONNECTORS.has(tokens[index + 1])
      ) {
        index += 1;
      }
      continue;
    }

    if (next !== undefined && QUANTITY_CONNECTORS.has(next)) {
      index += 1;
    }
    pluralizeNext = true;
  }

  return kept.join(' ');
}

function pluralizeSpanish(word: string): string {
  if (!/^\p{L}+$/u.test(word) || word.length < 2) {
    return word;
  }
  if (word.endsWith('s') && word.length > 3) {
    return word;
  }
  if (word.endsWith('z')) {
    return `${word.slice(0, -1)}ces`;
  }
  if (word.endsWith('ión')) {
    return `${word.slice(0, -3)}iones`;
  }
  if (/[aeiouáéíóú]$/u.test(word)) {
    return `${word}s`;
  }
  return `${stripAccents(word)}es`;
}

function stripAccents(text: string): string {
  return text.normalize('NFD').replace(/\p{M}+/gu, '');
}

/**
 * Variantes en singular de una consulta ya plegada.
 *
 * VTEX no encuentra `platanos` pero sí `platano`, así que cuando la consulta
 * original devuelve cero productos se prueba primero quitando la `-s` final y
 * después deshaciendo el plural en `-es` (`panes` → `pan`, `arroces` → `arroz`).
 * El orden importa: `leches` necesita quitar solo la `s`, mientras que `panes`
 * necesita quitar `es`. Solo se generan variantes cuando la consulta acaba en
 * `s`; una palabra invariable se queda como está.
 */
export function singularQueryVariants(query: string): string[] {
  const words = query.split(' ');
  const candidates = [
    words.map(singularByDroppingS).join(' '),
    words.map(singularByDroppingEs).join(' '),
  ];

  const variants = new Set<string>();
  for (const candidate of candidates) {
    if (candidate !== query && /\p{L}/u.test(candidate)) {
      variants.add(candidate);
    }
  }
  return [...variants];
}

function singularByDroppingS(word: string): string {
  return word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : word;
}

function singularByDroppingEs(word: string): string {
  if (word.endsWith('ces') && word.length > 4) {
    return `${word.slice(0, -3)}z`;
  }
  if (word.endsWith('es') && word.length > 4) {
    return word.slice(0, -2);
  }
  return singularByDroppingS(word);
}

function isSignificantTerm(term: string): boolean {
  if (term.length < 2 || /^\d+$/.test(term)) {
    return false;
  }
  return !STOPWORDS.has(term) && !UNIT_WORDS.has(term);
}

/**
 * Reduce la respuesta de VTEX a la familia de la consulta.
 *
 * VTEX busca en todo el catálogo y su `ft` puede devolver productos de otra
 * familia: `leche` trae chocolates con leche y `pan` trae panela. Por eso el
 * primer término significativo manda en dos niveles:
 *
 * 1. Si alguna categoría del resultado contiene ese término, solo se aceptan
 *    productos de esa categoría. Es la señal más fiable de familia.
 * 2. Si ninguna categoría lo contiene, se acepta el término como palabra del
 *    nombre o la marca, con plural y acentos.
 *
 * Los demás términos solo ordenan. No se corta la lista: el usuario ve todas
 * las presentaciones de la familia que devuelve VTEX.
 */
export function toCatalogResults(
  data: unknown,
  terms: readonly string[],
  options: { requireCategory?: boolean } = {},
): CatalogResult[] {
  const normalizedTerms = terms
    .map(normalizeForMatch)
    .filter((term) => term.length > 0);
  if (!Array.isArray(data) || normalizedTerms.length === 0) {
    return [];
  }

  const primary = normalizedTerms[0];
  const seen = new Set<string>();
  const candidates: Array<{
    result: CatalogResult;
    categoryMatch: boolean;
    haystack: string;
  }> = [];

  for (const raw of data) {
    const product = asRecord(raw);
    if (!product) {
      continue;
    }

    const productId = readId(product.productId);
    const name = readText(product.productName, 200);
    if (productId === null || name === null) {
      continue;
    }

    const brand = readText(product.brand, 80);
    const categoryHaystack = normalizeForMatch(readCategoryNames(product));
    const nameHaystack = normalizeForMatch(`${name} ${brand ?? ''}`);
    const categoryMatch = matchesTerm(categoryHaystack, primary);
    const nameMatch = matchesTerm(nameHaystack, primary);

    if (!categoryMatch && !nameMatch) {
      continue;
    }
    if (seen.has(productId)) {
      continue;
    }

    const offer = pickOffer(product);
    if (!offer) {
      continue;
    }

    seen.add(productId);
    candidates.push({
      result: {
        productId,
        name,
        brand,
        presentation: readPresentation(offer.itemName, name, brand),
        priceCents: offer.priceCents,
        imageUrl: offer.imageUrl,
      },
      categoryMatch,
      haystack: `${nameHaystack} ${categoryHaystack}`,
    });
  }

  // Solo se restringe a categoría si la propia respuesta demuestra que existe
  // una categoría de la familia; si ninguna la nombra, el nombre sigue valiendo.
  // En modo progresivo la primera página fija la decisión (`requireCategory`)
  // para que las siguientes no acepten otra familia solo porque su página no
  // repita la categoría.
  const familyHasCategory =
    options.requireCategory === true ||
    candidates.some((entry) => entry.categoryMatch);
  const scored = candidates
    .filter((entry) => !familyHasCategory || entry.categoryMatch)
    .map((entry) => ({
      result: entry.result,
      score: scoreMatch(entry.haystack, normalizedTerms) + (entry.categoryMatch ? 1 : 0),
    }));

  scored.sort((left, right) => {
    if (right.score !== left.score) {
      return right.score - left.score;
    }
    return left.result.name.localeCompare(right.result.name, 'es');
  });

  return scored.map((entry) => entry.result);
}

/**
 * Indica si una página trae al menos un producto cuya categoría nombra la
 * familia. El modo progresivo usa esta señal para exigir la misma categoría en
 * las páginas siguientes, aunque en ellas no aparezca.
 */
export function pageHasFamilyCategory(
  data: unknown,
  terms: readonly string[],
): boolean {
  if (!Array.isArray(data) || terms.length === 0) {
    return false;
  }
  const primary = terms
    .map(normalizeForMatch)
    .find((term) => term.length > 0);
  if (primary === undefined) {
    return false;
  }

  return data.some((raw) => {
    const product = asRecord(raw);
    if (!product) {
      return false;
    }
    return matchesTerm(normalizeForMatch(readCategoryNames(product)), primary);
  });
}

function pickOffer(product: Record<string, unknown>): {
  itemName: string | null;
  priceCents: number;
  imageUrl: string | null;
} | null {
  const items = Array.isArray(product.items) ? product.items : [];
  for (const rawItem of items) {
    const item = asRecord(rawItem);
    if (!item) {
      continue;
    }
    const sellers = Array.isArray(item.sellers) ? item.sellers : [];
    for (const rawSeller of sellers) {
      const seller = asRecord(rawSeller);
      if (!seller) {
        continue;
      }
      // VTEX escribe `commertialOffer` (con la errata histórica de la API).
      const offer = asRecord(seller.commertialOffer);
      if (!offer) {
        continue;
      }
      const price = toPositiveNumber(offer.Price);
      if (price === null) {
        continue;
      }
      const priceCents = Math.round(price * 100);
      if (
        priceCents < 1 ||
        priceCents > CATALOG_LIMITS.maxPriceCents
      ) {
        continue;
      }
      const itemName =
        readText(item.nameComplete, 200) ?? readText(item.name, 200);
      return {
        itemName,
        priceCents,
        imageUrl: readImageUrl(item),
      };
    }
  }
  return null;
}

function readImageUrl(item: Record<string, unknown>): string | null {
  const images = Array.isArray(item.images) ? item.images : [];
  for (const rawImage of images) {
    const image = asRecord(rawImage);
    if (!image) {
      continue;
    }
    const candidate = readText(image.imageUrl, 500);
    const httpsUrl = candidate === null ? null : toHttpsUrl(candidate);
    if (httpsUrl !== null) {
      return httpsUrl;
    }
  }
  return null;
}

function toHttpsUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function readPresentation(
  itemName: string | null,
  productName: string,
  brand: string | null,
): string | null {
  if (itemName === null) {
    return null;
  }
  const normalizedItem = normalizeForMatch(itemName);
  const normalizedProduct = normalizeForMatch(productName);
  if (normalizedItem === normalizedProduct) {
    return null;
  }
  if (brand !== null && normalizedItem === normalizeForMatch(`${brand} ${productName}`)) {
    return null;
  }
  return itemName;
}

function readCategoryNames(product: Record<string, unknown>): string {
  const categories = Array.isArray(product.categories) ? product.categories : [];
  return categories
    .filter((category): category is string => typeof category === 'string')
    .join(' ');
}

function scoreMatch(haystack: string, terms: readonly string[]): number {
  let score = 1;
  for (const term of terms.slice(1)) {
    if (matchesTerm(haystack, term)) {
      score += 1;
    }
  }
  return score;
}

/**
 * Compara por palabras completas, admitiendo el plural español en ambos
 * sentidos. No se usa `includes`: con `pan` haría match con `panela`, que es
 * otra familia. Para términos de cuatro letras o más se admite un prefijo
 * corto, de modo que `yogur` encuentra `yogurt` sin abrir la puerta a `panela`.
 */
function matchesTerm(haystack: string, term: string): boolean {
  const termForms = singularForms(term);
  const words = haystack.split(' ').filter((word) => word.length > 0);
  return words.some((word) => {
    if (word === term || word === `${term}s` || word === `${term}es`) {
      return true;
    }
    // El término ya viene en plural (`sardinas`): también vale el singular
    // que aparece en el nombre o la categoría (`sardina`).
    for (const form of singularForms(word)) {
      if (termForms.has(form)) {
        return true;
      }
    }
    return (
      term.length >= 4 &&
      word.startsWith(term) &&
      word.length <= term.length + 3
    );
  });
}

/**
 * Formas singulares probables de una palabra. Se generan varias porque el
 * plural español no siempre se deshace con una sola regla: `leches` → `leche`
 * (quitar la `s`) y `arroces` → `arroz` (quitar `es` y recuperar la `z`).
 */
function singularForms(word: string): Set<string> {
  const forms = new Set<string>([word]);
  if (word.endsWith('ces') && word.length > 4) {
    forms.add(`${word.slice(0, -3)}z`);
  }
  if (word.endsWith('es') && word.length > 4) {
    forms.add(word.slice(0, -2));
  }
  if (word.endsWith('s') && word.length > 3) {
    forms.add(word.slice(0, -1));
  }
  return forms;
}

function normalizeForMatch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(UNSAFE_CHARACTERS, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function readId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 && trimmed.length <= 40 ? trimmed : null;
  }
  return null;
}

function readText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : null;
}

function toPositiveNumber(value: unknown): number | null {
  const number = typeof value === 'string' ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number > 0
    ? number
    : null;
}
