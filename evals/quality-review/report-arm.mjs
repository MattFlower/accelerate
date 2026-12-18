// Same arm identity as failures-report.mjs.
export function armKey({ runtime, modelRequested, effortRequested, promptBuilder, droppedField }) {
  return [runtime, modelRequested, effortRequested, promptBuilder ?? null, droppedField ?? 'off'];
}
