// Forge entry points (see manifest.yml `function` handlers).
import { buildResolver } from './resolvers';

export const resolver = buildResolver();
export { ingest } from './webtrigger/ingest';
export { assessRollback, undoHorizonTool } from './mcp/actions';
