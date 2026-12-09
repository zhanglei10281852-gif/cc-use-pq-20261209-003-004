// Compatibility entry point: the generation registry lives in
// ./generations.js (plural). This singular path re-exports the same registry
// for callers and tests that name the module after the concept.
export * from './generations.js';
