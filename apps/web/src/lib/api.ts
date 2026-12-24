/** Browser-side API client. Same-origin, so the session cookie and Origin header go along. */

export class ApiError extends Error {
  override name = 'ApiError';
  readonly status: number;
  /** The full problem document, for responses that carry extra detail (e.g. connection test steps). */
  readonly problem: Record<string, unknown> | null;
  constructor(status: number, message: string, problem: Record<string, unknown> | null = null) {
    super(message);
    this.status = status;
    this.problem = problem;
  }
}

export async function api<T = void>(
  path: string,
  options: { method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'; body?: unknown } = {},
): Promise<T> {
  const res = await fetch(`/api/v1${path}`, {
    method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
    headers: options.body === undefined ? {} : { 'content-type': 'application/json' },
    body: options.body === undefined ? null : JSON.stringify(options.body),
    credentials: 'same-origin',
  });
  if (!res.ok) {
    const problem = (await res.json().catch(() => null)) as
      ({ title?: string } & Record<string, unknown>) | null;
    throw new ApiError(res.status, friendlyMessage(res.status, problem?.title), problem);
  }
  return (res.status === 204 || res.status === 202 ? undefined : await res.json()) as T;
}

function friendlyMessage(status: number, title: string | undefined): string {
  if (status === 400 && title?.startsWith('body/')) {
    // Validation errors look like "body/password Too small: ...".
    if (title.includes('password')) return 'Passwords must be at least 10 characters.';
    if (title.includes('email')) return 'Enter a valid email address.';
    return 'Please check the form and try again.';
  }
  if (status >= 500) return 'Something went wrong on the server. Please try again.';
  return title ?? 'Request failed.';
}

/** A text field's value from a form submission ('' when missing). */
export function formText(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value : '';
}
