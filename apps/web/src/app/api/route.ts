/** Nothing is here. Without this, `/[slug]` would look for a page named "api". */
export function GET() {
  return new Response(null, { status: 404 });
}
