// @ts-check

/** An error the calling app can act on. `code` is stable, `message` is for people. */
export class BillingError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {ErrorOptions} [options]
   */
  constructor(code, message, options) {
    super(message, options);
    this.name = "BillingError";
    this.code = code;
  }
}
