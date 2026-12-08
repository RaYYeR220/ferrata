// core/embed.ts imports node:url only under Node; the browser build never reaches it.
export function fileURLToPath(): never {
  throw new Error('node:url is not available in the browser build');
}
