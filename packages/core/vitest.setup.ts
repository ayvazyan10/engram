import { switchEmbeddingModel } from './src/embedding/Embedder.js';

// Most tests need some model, not the default one, which is larger and slower.
switchEmbeddingModel('Xenova/paraphrase-multilingual-MiniLM-L12-v2');
