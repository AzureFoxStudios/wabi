/**
 * Whether this page can encrypt at all. Browsers give the tools for it only to https, and to the
 * server's own computer. In a home network without https there is no key on this device and none can be made.
 */
export const canKeepKeys = (): boolean => Boolean(globalThis.crypto?.subtle);

/** Why it can't: nearly always the address. Over https it is a browser too old or too locked down for it. */
export const addressIsToBlame = (): boolean => !globalThis.isSecureContext;
