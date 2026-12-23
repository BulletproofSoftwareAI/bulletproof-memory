/** The ids of a Qdrant points/delete body: a list, or the has_id of a conditional delete. */
export const deletedIds = (body: any): any[] =>
  body?.points ?? body?.filter?.must?.find((c: any) => Array.isArray(c?.has_id))?.has_id ?? [];
