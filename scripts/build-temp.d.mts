export const buildTempRoot: string;
export function ensureBuildTemp(): string;
export function ensureBuildDir(...segments: string[]): string;
export function newBuildTemp(prefix: string): string;
export function buildTempEnvironment(parent: NodeJS.ProcessEnv, directory?: string): NodeJS.ProcessEnv;
