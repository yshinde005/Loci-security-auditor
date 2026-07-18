// Shared mutable counter wired from the orchestrator into both the supervisor
// router (executor spend callback) and the supervisor loop (budget math).
export class SpendTracker {
  private _supervisorInput = 0;
  private _executorInput = 0;
  private _executorOutput = 0;
  private _verifierInput = 0;
  private _verifierOutput = 0;
  private _chainInput = 0;
  private _chainOutput = 0;

  addSupervisorInput(tokens: number): void {
    this._supervisorInput += tokens;
  }

  addExecutorSpend(inputTokens: number, outputTokens: number): void {
    this._executorInput += inputTokens;
    this._executorOutput += outputTokens;
  }

  addVerifierSpend(inputTokens: number, outputTokens: number): void {
    this._verifierInput += inputTokens;
    this._verifierOutput += outputTokens;
  }

  addChainSpend(inputTokens: number, outputTokens: number): void {
    this._chainInput += inputTokens;
    this._chainOutput += outputTokens;
  }

  /** Supervisor + executor + verifier + chain input — used for budget enforcement. */
  get totalInputTokens(): number {
    return this._supervisorInput + this._executorInput + this._verifierInput + this._chainInput;
  }

  get supervisor(): number {
    return this._supervisorInput;
  }

  get executorInputTotal(): number {
    return this._executorInput;
  }

  get executorOutputTotal(): number {
    return this._executorOutput;
  }

  get verifierInputTotal(): number {
    return this._verifierInput;
  }

  get verifierOutputTotal(): number {
    return this._verifierOutput;
  }

  get chainInputTotal(): number {
    return this._chainInput;
  }

  get chainOutputTotal(): number {
    return this._chainOutput;
  }
}
