import { HttpCatalogClient } from '@/infrastructure/catalog/catalogClient';

const baseUrl = 'https://api.example.com/api/catalog';

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function product(index: number, imageUrl: string | null = null) {
  return {
    productId: String(index),
    name: `Pan ${index}`,
    brand: 'Marca',
    presentation: null,
    priceCents: 100 + index,
    imageUrl,
  };
}

describe('HttpCatalogClient', () => {
  const originalFetch = global.fetch;
  const fetchMock = jest.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('devuelve todos los resultados y no envía un límite artificial', async () => {
    const results = Array.from({ length: 12 }, (_, index) => product(index));
    fetchMock.mockResolvedValue(jsonResponse({ results }));

    const outcome = await new HttpCatalogClient(baseUrl).search('pan');

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }
    expect(outcome.products).toHaveLength(12);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain('q=pan');
    expect(url).not.toContain('limit=');
  });

  it('pide una página concreta y devuelve cómo continuar', async () => {
    const results = Array.from({ length: 3 }, (_, index) => product(index));
    fetchMock.mockResolvedValue(
      jsonResponse({
        query: 'pan',
        resolvedQuery: 'pan',
        page: 0,
        total: 133,
        hasMore: true,
        results,
      }),
    );

    const outcome = await new HttpCatalogClient(baseUrl).search('pan', {
      page: 0,
    });

    expect(outcome).toMatchObject({
      ok: true,
      hasMore: true,
      nextPage: 1,
      resolvedQuery: 'pan',
    });
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain('q=pan');
    expect(url).toContain('page=0');
  });

  it('parsea la señal de categoría de la primera página', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        query: 'leche',
        resolvedQuery: 'leche',
        page: 0,
        total: 133,
        hasMore: true,
        familyHasCategory: true,
        results: [product(1)],
      }),
    );

    const outcome = await new HttpCatalogClient(baseUrl).search('leche', {
      page: 0,
    });

    expect(outcome).toMatchObject({
      ok: true,
      hasMore: true,
      familyHasCategory: true,
    });
    expect(fetchMock.mock.calls[0][0] as string).not.toContain('family=1');
  });

  it('exige la categoría en las páginas siguientes', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        query: 'leche',
        resolvedQuery: 'leche',
        page: 1,
        total: 133,
        hasMore: false,
        familyHasCategory: true,
        results: [product(1)],
      }),
    );

    await new HttpCatalogClient(baseUrl).search('leche', {
      page: 1,
      familyOnly: true,
    });

    expect(fetchMock.mock.calls[0][0] as string).toContain('family=1');
  });

  it('trata una respuesta sin metadatos como búsqueda completa', async () => {
    const results = Array.from({ length: 2 }, (_, index) => product(index));
    fetchMock.mockResolvedValue(jsonResponse({ results }));

    const outcome = await new HttpCatalogClient(baseUrl).search('pan');

    expect(outcome).toMatchObject({
      ok: true,
      hasMore: false,
      nextPage: null,
      resolvedQuery: 'pan',
    });
  });

  it('acepta solo imágenes HTTPS y conserva el producto si la URL no sirve', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        results: [
          product(1, 'https://gruporamos.vteximg.com.br/pan.jpg'),
          product(2, 'http://gruporamos.vteximg.com.br/pan.jpg'),
          product(3, null),
        ],
      }),
    );

    const outcome = await new HttpCatalogClient(baseUrl).search('pan');

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }
    expect(outcome.products.map((entry) => entry.imageUrl)).toEqual([
      'https://gruporamos.vteximg.com.br/pan.jpg',
      null,
      null,
    ]);
  });

  it('traduce una respuesta rota y un error de consulta', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ results: 'no-es-lista' }));
    const broken = await new HttpCatalogClient(baseUrl).search('pan');
    expect(broken).toEqual({ ok: false, reason: 'invalid_response' });

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'invalid_query' }, 400));
    const invalid = await new HttpCatalogClient(baseUrl).search('a');
    expect(invalid).toEqual({ ok: false, reason: 'invalid_query' });
  });
});
