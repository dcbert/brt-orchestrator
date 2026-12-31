// A link from the forge or from a model ends up in the browser; only web links may get there.
export const webUrl = (url: string | undefined): string | undefined =>
  url !== undefined && /^https?:\/\//i.test(url) ? url : undefined;
