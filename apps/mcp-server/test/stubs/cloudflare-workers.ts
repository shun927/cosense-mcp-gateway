export class WorkerEntrypoint<TEnv = unknown> {
  protected env: TEnv;
  protected ctx: ExecutionContext;
  constructor(ctx: ExecutionContext, env: TEnv) {
    this.ctx = ctx;
    this.env = env;
  }
}

export class WorkflowEntrypoint<TEnv = unknown, _TParams = unknown> {
  protected env: TEnv;
  protected ctx: ExecutionContext;
  constructor(ctx: ExecutionContext, env: TEnv) {
    this.ctx = ctx;
    this.env = env;
  }
}
