/** An error the user should see as a clean message, not a stack trace. */
export class OrchError extends Error {
  /**
   * @param {string} message
   * @param {string} [code]
   * @param {{json?: boolean}} [extras] `json` is set by the parser when `--json` selected output mode
   */
  constructor(message, code = 'orch-error', extras = {}) {
    super(message);
    this.name = 'OrchError';
    this.code = code;
    if (extras.json != null) this.json = extras.json;
  }
}
