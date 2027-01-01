import { switchEmbeddingModel } from '@engram-ai-memory/core';

// Most tests need some model, not the default one, which is larger and slower.
switchEmbeddingModel('Xenova/paraphrase-multilingual-MiniLM-L12-v2');
