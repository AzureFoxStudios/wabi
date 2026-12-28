/** Books the Reader opens page by page or chapter by chapter. */
export const isBookFile = (name: string | null | undefined): boolean => /\.(epub|pdf)$/i.test(name ?? '');
