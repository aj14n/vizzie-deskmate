export const AXIS_SIZING_FIELDS: string[];
export const READABLE_FIELDS: string[];
export const EDITABLE_FIELDS: string[];
export const OPERATION_KINDS: string[];
export const DELIVERABLE_OPERATIONS: string[];
export const MAX_ASSET_BYTES: number;
export const MAX_INPUT_BYTES: number;
export const MAX_TEXT_LENGTH: number;
export const MAX_SELECTION: number;
export function selectionTextLimit(count: number): number;
export const CANVAS_PROTOCOL: number;
export const ACTIVE_TASK_STATES: readonly string[];
export function isActiveTaskState(state: string): boolean;
export const EXPORT_FORMATS: Record<string, [string, string]>;
export const MAX_EXPORT_BYTES: number;
export const EXPORT_CHUNK_BYTES: number;
export function validNodeId(id: unknown): id is string;
export function writeTargets(operations: {op:string}[]): {id:string;targetName?:string}[];
export function receiptPlacements(result: unknown, count: number): {
  placements?: { index:number; assetId:string; nodeId:string; outputId?:string }[];
};
export function receiptEvidence(result: unknown, binding: { fileKey:string; pageId:string },
  state: string, operationCount?: number): object | undefined;
export function receiptProofs(result: unknown, deliverables: {nodeId: string}[]): {proofs?: {id: string; signature: string}[]};
export function modifiesCanvas(op: unknown): boolean;
export function validateOperations<T extends {op:string}>(operations: T[]): T[];
export function proofVersion(signature: string): 1 | 2 | 3;
export function editableState(node: SceneNode, includePosition?: boolean): Record<string, unknown>;
export function solidShapeState(node: unknown): string | undefined;
