// Stands in for @huggingface/transformers in the web build: the page never embeds (routes show by signature,
// and the server embeds goals when it records a walk). Importing it fails loudly instead of loading a model.
export const env = {} as Record<string, unknown>;
export function pipeline(): never {
  throw new Error('goal embeddings are not available in the browser build');
}
