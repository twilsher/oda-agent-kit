import { z } from 'zod';
import {
  normalizeCart,
  OdaSlotPickerDeliverySlotsSchema,
  OdaOrderHistorySchema,
  OdaOrderDetailsSchema,
  OdaProductListDetailSchema,
  OdaProductListSummaryPageSchema,
  OdaProductDetailSchema,
  OdaRawCartSchema,
  OdaSearchResponseSchema,
} from './schemas.js';
import { buildUrl, DEFAULT_BASE_URL } from './utils.js';
import type {
  OdaCart,
  OdaCartItem,
  OdaCartMutationItem,
  OdaClientConfig,
  OdaCredentials,
  OdaDeliverySlot,
  OdaHttpClient,
  OdaHttpMethod,
  OdaHttpRequest,
  OdaHttpResponse,
  OdaOrderHistory,
  OdaOrderDetails,
  OdaProductListSummary,
  OdaRawQueryValue,
  OdaProduct,
  OdaSearchResponse,
  OdaSessionStore,
  OdaShoppingList,
} from './types.js';

const DEFAULT_CSRF_PAGE_URL = 'https://oda.com/no/user/login/';

/** node-fetch v3 Headers augmentation for the non-standard `raw()` method. */
interface NodeFetchHeadersWithRaw {
  raw?(): Record<string, string[]>;
}

type FetchResponse = Awaited<ReturnType<typeof import('node-fetch')['default']>>;

type OdaRawCart = z.infer<typeof OdaRawCartSchema>;
type OdaRawCartItem = NonNullable<OdaRawCart['groups']>[number]['items'][number] & {
  quantity_added_by_agent?: number;
  source_added_from?: Array<{
    id?: number | string;
    source?: string;
    quantity?: number | string;
  }>;
};

class InMemorySessionStore implements OdaSessionStore {
  private token: string | null = null;
  private csrf: string | null = null;

  getSessionToken(): string | null {
    return this.token;
  }

  setSessionToken(token: string): void {
    this.token = token;
  }

  clearSessionToken(): void {
    this.token = null;
  }

  getCsrfToken(): string | null {
    return this.csrf;
  }

  setCsrfToken(token: string): void {
    this.csrf = token;
  }

  clearCsrfToken(): void {
    this.csrf = null;
  }
}

/**
 * Cookie-aware HTTP client for the Oda API.
 *
 * Maintains an internal cookie jar populated from `Set-Cookie` response headers.
 * All requests automatically include the tracked cookies, and POST/DELETE
 * requests also include the `X-CSRFToken` header required by Oda's Django backend.
 *
 * Call `prefetch(url)` before `login()` to acquire the initial CSRF token by
 * loading the Oda login page.
 */
class NodeFetchHttpClient implements OdaHttpClient {
  private readonly cookieJar: Map<string, string> = new Map();

  constructor(private readonly baseUrl: string) {}

  /**
   * Resolve a fetch implementation: prefer the native global fetch (Node 18.x+
   * with --experimental-fetch, Node 21+, Node 24 / OpenClaw) and fall back to
   * dynamically importing `node-fetch` for older runtimes.
   */
  private async resolveFetch(): Promise<typeof globalThis.fetch> {
    if (typeof globalThis.fetch === 'function') {
      return globalThis.fetch.bind(globalThis) as typeof globalThis.fetch;
    }

    // Use `new Function` to produce a true dynamic import that works from CJS
    // bundles without being statically rewritten by TypeScript/bundlers.
    const imported = await (new Function(
      'specifier',
      'return import(specifier)',
    ) as (specifier: string) => Promise<{ default: typeof globalThis.fetch }>)('node-fetch');

    return imported.default as unknown as typeof globalThis.fetch;
  }

  /** GET `url` to seed the cookie jar (e.g. to acquire a CSRF token). */
  async prefetch(url: string): Promise<void> {
    const fetch = await this.resolveFetch();
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        'User-Agent': 'Mozilla/5.0 (compatible; oda-agent-kit)',
        'Accept-Language': 'no,nb;q=0.9,en;q=0.8',
      },
      redirect: 'follow',
    });
    this.parseCookies(response as unknown as FetchResponse);
  }

  /** Return the current CSRF token from the cookie jar, or null. */
  getCsrfToken(): string | null {
    return this.cookieJar.get('csrftoken') ?? null;
  }

  private parseCookies(response: FetchResponse): void {
    // node-fetch v3: use raw() if available, else fall back to forEach
    const rawHeaders = (response.headers as NodeFetchHeadersWithRaw).raw?.();
    const setCookieValues: string[] = rawHeaders?.['set-cookie'] ?? [];

    if (setCookieValues.length === 0) {
      response.headers.forEach((value: string, key: string) => {
        if (key.toLowerCase() === 'set-cookie') {
          setCookieValues.push(value);
        }
      });
    }

    for (const cookieStr of setCookieValues) {
      const parts = cookieStr.split(';');
      const nameValue = parts[0] ?? '';
      const eqIdx = nameValue.indexOf('=');
      if (eqIdx > 0) {
        const name = nameValue.substring(0, eqIdx).trim();
        const val = nameValue.substring(eqIdx + 1).trim();
        this.cookieJar.set(name, val);
      }
    }
  }

  private buildCookieHeader(extra: Record<string, string> = {}): string {
    const merged = new Map(this.cookieJar);
    for (const [k, v] of Object.entries(extra)) {
      merged.set(k, v);
    }
    return Array.from(merged.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  async request(req: OdaHttpRequest): Promise<OdaHttpResponse> {
    const fetch = await this.resolveFetch();

    const url = req.path.startsWith('http') ? req.path : buildUrl(this.baseUrl, req.path);

    const headers: Record<string, string> = { ...req.headers };

    const cookieHeader = this.buildCookieHeader();
    if (cookieHeader) {
      headers['Cookie'] = cookieHeader;
    }

    // Mutations require the CSRF token both in the Cookie header and as X-CSRFToken
    const csrf = this.getCsrfToken();
    if (csrf && req.method !== 'GET') {
      headers['X-CSRFToken'] = csrf;
    }

    const response = await fetch(url, {
      method: req.method,
      headers,
      body: req.body,
    });

    this.parseCookies(response as unknown as FetchResponse);

    // Capture cookie snapshot for the caller
    const cookieSnapshot: Record<string, string> = Object.fromEntries(this.cookieJar);

    return {
      ok: response.ok,
      status: response.status,
      json: async () => response.json() as Promise<unknown>,
      getCookies: () => cookieSnapshot,
    };
  }
}

/**
 * HTTP client for the Oda grocery API.
 *
 * Handles session-based authentication (cookie + CSRF) and exposes typed
 * methods for products, cart management, order history, shopping lists, and
 * delivery slots.
 *
 * Inspired by the working implementation in gbbirkisson/mcp-oda.
 */
export class OdaClient {
  private readonly credentials: OdaCredentials | undefined;
  private readonly httpClient: OdaHttpClient;
  private readonly sessionStore: OdaSessionStore;
  private readonly csrfPageUrl: string;
  private readonly now: () => Date;

  constructor(private readonly config: OdaClientConfig) {
    this.credentials = config.credentials;
    this.httpClient = config.httpClient ?? new NodeFetchHttpClient(config.baseUrl ?? DEFAULT_BASE_URL);
    this.sessionStore = config.sessionStore ?? new InMemorySessionStore();
    this.csrfPageUrl = config.csrfPageUrl ?? DEFAULT_CSRF_PAGE_URL;
    this.now = config.now ?? (() => new Date());
  }

  /**
   * Authenticate with the Oda API and store the session token.
   *
   * Uses Oda's cookie-based login flow:
   * 1. GETs the login page (if the HTTP client supports `prefetch`) to acquire
   *    an initial CSRF token.
   * 2. POSTs credentials to `/user/login/` with `X-CSRFToken` header.
   * 3. Extracts the `sessionid` cookie from the response and stores it.
   *
   * Call this before any authenticated method.
   */
  async login(): Promise<void> {
    if (!this.credentials) {
      throw new Error('Credentials are required to login.');
    }

    // Step 1: acquire CSRF token by loading the login page (NodeFetchHttpClient only)
    const cookieCapableClient = this.httpClient as { prefetch?: (url: string) => Promise<void>; getCsrfToken?: () => string | null };
    if (typeof cookieCapableClient.prefetch === 'function') {
      await cookieCapableClient.prefetch(this.csrfPageUrl);
      const csrf = cookieCapableClient.getCsrfToken?.();
      if (csrf) {
        this.sessionStore.setCsrfToken?.(csrf);
      }
    }

    // Step 2: POST credentials — the real Oda API uses `username` (not `email`)
    const response = await this.httpClient.request({
      method: 'POST',
      path: '/user/login/',
      headers: this.mutationHeaders(),
      body: JSON.stringify({
        username: this.credentials.email,
        password: this.credentials.password,
      }),
    });

    if (!response.ok) {
      throw await this.createApiError('/user/login/', response, 'Login failed');
    }

    // Step 3: persist session identity from response cookies
    const cookies = response.getCookies?.();
    if (!cookies) {
      throw await this.createApiError('/user/login/', response, 'Login failed: missing response cookies');
    }

    const sessionId = cookies['sessionid'];
    if (!sessionId) {
      throw await this.createApiError('/user/login/', response, 'Login failed: missing session cookie');
    }

    this.sessionStore.setSessionToken(sessionId);

    if (cookies['csrftoken']) {
      this.sessionStore.setCsrfToken?.(cookies['csrftoken']);
    }
  }

  /** Remove the stored session token. */
  logout(): void {
    this.sessionStore.clearSessionToken();
    this.sessionStore.clearCsrfToken?.();
  }

  /** Search for products by query string. */
  async searchProducts(query: string): Promise<OdaSearchResponse> {
    const response = await this.get(`/search/mixed/?q=${encodeURIComponent(query)}&type=product`, OdaSearchResponseSchema);
    return response.query ? response : { ...response, query };
  }

  /** Get a single product by its ID. */
  async getProduct(productId: number): Promise<OdaProduct> {
    return this.get(`/products/${productId}/`, OdaProductDetailSchema);
  }

  /** Retrieve the current cart. */
  async getCart(): Promise<OdaCart> {
    const raw = await this.getRawCart();
    return normalizeCart(raw);
  }

  /**
   * Add a product to the cart or update its quantity.
   *
   * The Oda cart API accepts `{items: [{product_id, quantity}]}` and returns
   * the full updated cart. This method normalises the response and returns the
   * matching cart item for the added product.
   */
  async addToCart(productId: number, quantity: number): Promise<OdaCartItem> {
    const raw = await this.post(
      '/cart/items/?group_by=recipes',
      { items: [{ product_id: productId, quantity }] },
      OdaRawCartSchema,
    );
    const cart = normalizeCart(raw);
    const item = cart.items.find((i) => i.product.id === productId);
    if (!item) {
      throw new OdaApiError(
        500,
        `POST /cart/items/ succeeded but product ${productId} was not found in the returned cart`,
      );
    }
    return item;
  }

  /**
   * Set the total cart quantity for a product.
   *
   * The Oda cart items endpoint adds the posted quantity to the existing one.
   * This method reads the cart and posts the difference. When the quantity
   * goes down, or the product is on more than one cart line, it removes every
   * line for the product and then adds the target quantity, so the cart ends
   * with one line for the product.
   */
  async setCartQuantity(productId: number, quantity: number): Promise<OdaCartItem> {
    if (!Number.isInteger(quantity) || quantity < 1) {
      throw new Error('quantity must be a positive integer; use removeFromCart to remove a product');
    }

    const current = await this.getRawCart();
    const lines = this.getRawCartItems(current).filter((item) => item.product.id === productId);
    const currentQuantity = lines.reduce((sum, item) => sum + item.quantity, 0);

    let raw: OdaRawCart = current;
    if (lines.length <= 1 && quantity > currentQuantity) {
      raw = await this.postCartItems([{ product_id: productId, quantity: quantity - currentQuantity }]);
    } else if (lines.length > 1 || quantity < currentQuantity) {
      await this.postCartItems(lines.flatMap((item) => this.buildRemoveCartItemMutations(item)));
      raw = await this.postCartItems([{ product_id: productId, quantity }]);
    }

    const items = normalizeCart(raw).items.filter((item) => item.product.id === productId);
    const total = items.reduce((sum, item) => sum + item.quantity, 0);
    if (items.length !== 1 || total !== quantity) {
      throw new OdaApiError(
        500,
        `Cart has ${total} of product ${productId} on ${items.length} line(s) after setting quantity ${quantity}`,
      );
    }
    return items[0];
  }

  /** Apply a product quantity delta through the cart items endpoint. */
  async updateCartItemQuantity(productId: number, quantity: number): Promise<OdaCart> {
    const raw = await this.post(
      '/cart/items/?group_by=recipes',
      { items: [{ product_id: productId, quantity }] },
      OdaRawCartSchema,
    );
    return normalizeCart(raw);
  }

  /** Remove every current cart contribution for a product by its product ID. */
  async removeFromCart(productId: number): Promise<OdaCart> {
    const raw = await this.getRawCart();
    const items = this.getRawCartItems(raw).filter((cartItem) => cartItem.product.id === productId);
    if (items.length === 0) {
      throw new OdaApiError(404, `Product ${productId} was not found in the current cart`);
    }

    return this.bulkUpdateCartItems(items.flatMap((item) => this.buildRemoveCartItemMutations(item)));
  }

  /** Remove a cart line item by its cart line ID. */
  async removeCartLine(cartLineId: number): Promise<OdaCart> {
    const raw = await this.getRawCart();
    const item = this.getRawCartItems(raw).find((cartItem) => (cartItem.item_id ?? cartItem.id) === cartLineId);
    if (!item) {
      throw new OdaApiError(404, `Cart line ${cartLineId} was not found in the current cart`);
    }

    return this.bulkUpdateCartItems(this.buildRemoveCartItemMutations(item));
  }

  /** Apply a batch of cart item mutations in one request, preserving per-item metadata. */
  async bulkUpdateCartItems(items: OdaCartMutationItem[]): Promise<OdaCart> {
    const raw = await this.post(
      '/cart/items/?group_by=recipes',
      { items },
      OdaRawCartSchema,
    );
    return normalizeCart(raw);
  }

  /** Clear all items from the cart. */
  async clearCart(): Promise<void> {
    const response = await this.httpClient.request({
      method: 'POST',
      path: '/cart/clear/',
      headers: this.mutationHeaders(),
      body: JSON.stringify({}),
    });

    if (!response.ok) {
      throw await this.createApiError('/cart/clear/', response, 'Clear cart failed');
    }
  }

  /** Flatten month groups. Numeric pages follow Oda's date cursors. */
  async getOrders(page = 1, throughDate?: string): Promise<OdaOrderHistory> {
    if (!Number.isInteger(page) || page < 1) throw new Error('page must be a positive integer');
    if (throughDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(throughDate)) {
      throw new Error('through_date must use YYYY-MM-DD');
    }
    let path = throughDate ? `/orders/?through-date=${throughDate}` : '/orders/';
    for (let current = 1; ; current++) {
      const history = await this.get(path, OdaOrderHistorySchema);
      if (current === page || !history.has_more) return current === page
        ? history : { results: [], has_more: false, get_more_url: null };
      if (!history.get_more_url) throw new Error('Order history has_more without get_more_url');
      const cursor = new URL(history.get_more_url, 'https://oda.com/api/v1/orders/');
      const date = cursor.searchParams.get('through-date');
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Invalid order history cursor');
      const nextPath = `/orders/?through-date=${date}`;
      if (path === nextPath) throw new Error('Order history cursor did not advance');
      path = nextPath;
    }
  }

  /** Get details by Oda's string order number. */
  async getOrder(orderNumber: string): Promise<OdaOrderDetails> {
    if (!/^[a-zA-Z0-9_-]+$/.test(orderNumber)) throw new Error('Invalid order_number');
    const details = await this.get(`/orders/${encodeURIComponent(orderNumber)}/`, OdaOrderDetailsSchema);
    return { ...details, summary: details.summary, order_number: orderNumber };
  }

  /** List product-list summaries from the live Oda saved-lists endpoint. */
  async getProductLists(page = 1, size = 50): Promise<OdaProductListSummary[]> {
    const response = await this.get(
      `/product-lists/?filter=product_lists&sort=default&size=${size}&page=${page}`,
      OdaProductListSummaryPageSchema,
    );

    return response.results;
  }

  /** Get a single saved-list detail from the live product-lists endpoint. */
  async getProductList(listId: number): Promise<OdaShoppingList> {
    return this.get(`/product-lists/${listId}/`, OdaProductListDetailSchema);
  }

  /** Create a saved shopping list. */
  async createShoppingList(name: string): Promise<OdaShoppingList> {
    return this.post('/product-lists/', { title: name }, OdaProductListDetailSchema);
  }

  /** Rename a saved shopping list. */
  async renameShoppingList(listId: number, name: string): Promise<OdaShoppingList> {
    return this.patch(`/product-lists/${listId}/`, { title: name }, OdaProductListDetailSchema);
  }

  /** Delete a saved shopping list. */
  async deleteShoppingList(listId: number): Promise<void> {
    await this.requestNoContent('DELETE', `/product-lists/${listId}/`, undefined, 'Delete shopping list failed');
  }

  /** Add or update a product quantity in a saved shopping list. Use 0 to remove it. */
  async updateShoppingListItem(listId: number, productId: number, quantity: number): Promise<OdaShoppingList> {
    return this.post(
      `/product-lists/${listId}/items/`,
      { items: [{ product_id: productId, quantity }] },
      OdaProductListDetailSchema,
    );
  }

  /** Add every item from a saved shopping list to the current cart. */
  async applyShoppingListToCart(listId: number): Promise<OdaCart> {
    const list = await this.getProductList(listId);
    const items = list.items
      .filter((item) => item.quantity !== 0)
      .map((item) => ({
        product_id: item.product.id,
        quantity: item.quantity,
        from_list_id: listId,
        tracking_list_name: list.name,
        tracking_location: 'PRODUCT_LIST_DETAIL',
      }));

    return this.bulkUpdateCartItems(items);
  }

  /** List saved shopping lists. */
  async getShoppingLists(): Promise<OdaShoppingList[]> {
    const lists = await this.getProductLists();
    return Promise.all(lists.map((list) => this.getProductList(list.id)));
  }

  /** List available delivery slots. */
  async getDeliverySlots(): Promise<OdaDeliverySlot[]> {
    const now = this.now();
    const today = this.formatOdaDate(now);
    const cacheBust = now.getTime();
    return this.get(
      `/slot-picker/slots/?num-days=3&date=${today}&_=${cacheBust}`,
      OdaSlotPickerDeliverySlotsSchema,
      this.noCacheReadHeaders(),
    );
  }

  /**
   * Select a delivery slot for the current cart.
   *
   * This reserves/updates the delivery window only; it does not place an order
   * and does not touch payment.
   */
  async setDeliverySlot(slotId: string): Promise<OdaDeliverySlot> {
    const deliverySlotId = /^\d+$/.test(slotId) ? Number(slotId) : slotId;

    await this.requestNoContent(
      'POST',
      '/slot-picker/info/',
      { deliverySlotId, inModal: false },
      'Select delivery slot failed',
    );
    const slots = await this.getDeliverySlots();
    const selected = slots.find((slot) => String(slot.id) === slotId);
    if (!selected) {
      throw new OdaApiError(
        500,
        `POST /slot-picker/info/ succeeded but slot ${slotId} was not found afterwards`,
      );
    }
    return selected;
  }

  /** Backwards-compatible alias for numeric delivery slot IDs. */
  async selectDeliverySlot(slotId: number): Promise<OdaDeliverySlot> {
    return this.setDeliverySlot(String(slotId));
  }

  /** Execute a raw Oda API request using the stored session and CSRF credentials. */
  async rawRequest(
    method: OdaHttpMethod,
    path: string,
    body?: unknown,
    query?: Record<string, OdaRawQueryValue>,
  ): Promise<unknown> {
    const requestPath = this.buildRawRequestPath(path, query);
    this.assertRawRequestAllowed(method, requestPath);

    const response = await this.httpClient.request({
      method,
      path: requestPath,
      headers: method === 'GET' ? this.readHeaders() : this.mutationHeaders(),
      body: method === 'GET' || body === undefined ? undefined : JSON.stringify(body),
    });

    if (!response.ok) {
      throw await this.createApiError(requestPath, response, `HTTP ${response.status}`);
    }

    if (response.status === 204) {
      return null;
    }

    try {
      return await response.json();
    } catch {
      return null;
    }
  }

  private async getRawCart(): Promise<OdaRawCart> {
    return this.get('/cart/?group-by=recipes', OdaRawCartSchema);
  }

  private async postCartItems(items: OdaCartMutationItem[]): Promise<OdaRawCart> {
    return this.post('/cart/items/?group_by=recipes', { items }, OdaRawCartSchema);
  }

  private getRawCartItems(raw: OdaRawCart): OdaRawCartItem[] {
    const groups = raw.groups ?? [{ items: raw.items ?? [] }];
    return groups.flatMap((group) => group.items) as OdaRawCartItem[];
  }

  private buildRemoveCartItemMutations(item: OdaRawCartItem): OdaCartMutationItem[] {
    const productId = item.product.id;
    const mutations: OdaCartMutationItem[] = [];

    for (const source of item.source_added_from ?? []) {
      const sourceQuantity = typeof source.quantity === 'number' ? source.quantity : Number(source.quantity);
      const fromListId = typeof source.id === 'number' ? source.id : Number(source.id);
      if (source.source === 'product_list' && Number.isFinite(fromListId) && sourceQuantity > 0) {
        mutations.push({
          product_id: productId,
          quantity: -sourceQuantity,
          from_list_id: fromListId,
        });
      }
    }

    if (typeof item.quantity_added_by_agent === 'number' && item.quantity_added_by_agent > 0) {
      mutations.push({
        product_id: productId,
        quantity: -item.quantity_added_by_agent,
      });
    }

    if (mutations.length === 0 && item.quantity > 0) {
      mutations.push({
        product_id: productId,
        quantity: -item.quantity,
      });
    }

    return mutations;
  }

  private readHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': 'Mozilla/5.0 (compatible; oda-agent-kit)',
      'Accept-Language': 'no,nb;q=0.9,en;q=0.8',
    };

    const cookieParts: string[] = [];
    const sessionToken = this.sessionStore.getSessionToken();
    if (sessionToken) {
      cookieParts.push(`sessionid=${sessionToken}`);
    }
    const csrfToken = this.sessionStore.getCsrfToken?.();
    if (csrfToken) {
      cookieParts.push(`csrftoken=${csrfToken}`);
    }
    if (cookieParts.length > 0) {
      headers['Cookie'] = cookieParts.join('; ');
    }

    return headers;
  }

  private mutationHeaders(): Record<string, string> {
    const headers = this.readHeaders();
    const csrfToken = this.sessionStore.getCsrfToken?.();
    if (csrfToken) {
      headers['X-CSRFToken'] = csrfToken;
      headers['Origin'] = 'https://oda.com';
      headers['Referer'] = 'https://oda.com/no/';
    }
    return headers;
  }

  private noCacheReadHeaders(): Record<string, string> {
    return {
      ...this.readHeaders(),
      'Cache-Control': 'no-cache, no-store, max-age=0',
      Pragma: 'no-cache',
    };
  }

  private formatOdaDate(date: Date): string {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Oslo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);

    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${values['year']}-${values['month']}-${values['day']}`;
  }

  private buildRawRequestPath(path: string, query?: Record<string, OdaRawQueryValue>): string {
    if (!path.startsWith('/') || path.startsWith('//') || /^https?:\/\//i.test(path)) {
      throw new Error('Raw Oda API path must be a relative path starting with "/".');
    }

    const [pathname, existingQuery = ''] = path.split('?', 2);
    const params = new URLSearchParams(existingQuery);

    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === null || value === undefined) {
        continue;
      }

      if (Array.isArray(value)) {
        for (const item of value) {
          params.append(key, String(item));
        }
      } else {
        params.append(key, String(value));
      }
    }

    const queryString = params.toString();
    return queryString ? `${pathname}?${queryString}` : pathname;
  }

  private assertRawRequestAllowed(method: OdaHttpMethod, path: string): void {
    if (method === 'GET') {
      return;
    }

    if (/^\/(?:checkout|payment(?:s|-methods)?|orders?)(?:\/|\?|$)/i.test(path)) {
      throw new Error('Raw Oda API mutations for checkout, payment, or submitted orders are out of scope for v0.');
    }
  }

  private async get<T>(
    path: string,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    headers: Record<string, string> = this.readHeaders(),
  ): Promise<T> {
    const response = await this.httpClient.request({
      method: 'GET',
      path,
      headers,
    });
    return this.parseResponse(path, response, schema);
  }

  private async post<T>(path: string, body: unknown, schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<T> {
    const response = await this.httpClient.request({
      method: 'POST',
      path,
      headers: this.mutationHeaders(),
      body: JSON.stringify(body),
    });
    return this.parseResponse(path, response, schema);
  }

  private async patch<T>(path: string, body: unknown, schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<T> {
    const response = await this.httpClient.request({
      method: 'PATCH',
      path,
      headers: this.mutationHeaders(),
      body: JSON.stringify(body),
    });
    return this.parseResponse(path, response, schema);
  }

  private async requestNoContent(
    method: 'POST' | 'DELETE',
    path: string,
    body: unknown,
    fallbackMessage: string,
  ): Promise<void> {
    const response = await this.httpClient.request({
      method,
      path,
      headers: this.mutationHeaders(),
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    if (!response.ok) {
      throw await this.createApiError(path, response, fallbackMessage);
    }
  }

  private async parseResponse<T>(path: string, response: OdaHttpResponse, schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<T> {
    if (!response.ok) {
      throw await this.createApiError(path, response, `HTTP ${response.status}`);
    }

    const json = await response.json();
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new OdaSchemaError(path, parsed.error.issues);
    }

    return parsed.data;
  }

  private async createApiError(path: string, response: OdaHttpResponse, fallbackMessage: string): Promise<OdaApiError> {
    let message = fallbackMessage;

    try {
      const body = await response.json();
      if (body && typeof body === 'object') {
        const payload = body as Record<string, unknown>;
        if (typeof payload['detail'] === 'string') {
          message = payload['detail'];
        }
      }
    } catch {
      // Ignore response parsing errors while preserving the original HTTP failure.
    }

    return new OdaApiError(response.status, `${path}: ${message}`);
  }
}

/** Thrown when the Oda API returns a non-2xx status code. */
export class OdaApiError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'OdaApiError';
  }
}

/** Thrown when an Oda API response does not match the expected schema. */
export class OdaSchemaError extends Error {
  constructor(
    public readonly path: string,
    public readonly issues: z.ZodIssue[],
  ) {
    super(`Invalid Oda API response for ${path}`);
    this.name = 'OdaSchemaError';
  }
}
