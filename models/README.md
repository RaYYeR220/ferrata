# Local models

`all-MiniLM-L6-v2/` is the quantized ONNX build of the sentence embedding model, used to embed walk goals (384 dimensions, mean pooled, normalized). It is loaded locally by `@huggingface/transformers`; nothing is downloaded at runtime.

- Source: https://huggingface.co/Xenova/all-MiniLM-L6-v2
- Revision: 751bff37182d3f1213fa05d7196b954e230abad9
- Original model: https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2
- License: Apache-2.0; the full text is in [LICENSES/Apache-2.0.txt](../LICENSES/Apache-2.0.txt)

Files: `onnx/model_quantized.onnx` (about 23 MB), `tokenizer.json`, `tokenizer_config.json`, `config.json`, `special_tokens_map.json`.
