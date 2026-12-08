// Local sentence embedding (all-MiniLM-L6-v2, quantized). Kept in its own module so code that
// never embeds does not load the model runtime.
const MODEL = 'all-MiniLM-L6-v2';
export const EMBED_DIM = 384;

type Extractor = (text: string, opts: { pooling: 'mean'; normalize: boolean }) => Promise<{ data: Float32Array | number[] }>;
let extractor: Promise<Extractor> | null = null;

async function modelsPath(): Promise<string> {
  const isNode = typeof process !== 'undefined' && !!process.versions?.node;
  if (!isNode) return '/models/';
  const { fileURLToPath } = await import('node:url');
  // packages/core/src (or dist) -> repo root -> models
  return fileURLToPath(new URL('../../../models/', import.meta.url));
}

function load(): Promise<Extractor> {
  extractor ??= (async () => {
    const { env, pipeline } = await import('@huggingface/transformers');
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    env.localModelPath = await modelsPath();
    return (await pipeline('feature-extraction', MODEL, { dtype: 'q8' })) as unknown as Extractor;
  })();
  extractor.catch(() => { extractor = null; });
  return extractor;
}

/** Mean-pooled, L2-normalized sentence embedding, length 384. Runs locally; never touches the network. */
export async function embed(text: string): Promise<Float32Array> {
  const run = await load();
  const out = await run(text, { pooling: 'mean', normalize: true });
  const v = Float32Array.from(out.data as ArrayLike<number>);
  if (v.length !== EMBED_DIM) throw new Error(`embedding has ${v.length} dimensions, expected ${EMBED_DIM}`);
  return v;
}
