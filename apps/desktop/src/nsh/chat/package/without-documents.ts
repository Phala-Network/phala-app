export const editsDocuments = false;
export const isRewriteAsk: typeof import("../engine/rewrite").isRewriteAsk = () => false;
export const createRewrite: typeof import("../engine/rewrite").createRewrite = () => async () => {
  throw new Error("Document editing is unavailable.");
};
