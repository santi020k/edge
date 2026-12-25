/**
 * Package READMEs open with a banner that GitHub and npm load from raw.githubusercontent.com. The site has its own
 * artwork and its Content-Security-Policy allows only its own images, so package pages leave that banner out.
 */
export const omitReadmeBanner = () => ({
  name: "omit-readme-banner",
  raw(node, context) {
    if (/^<p align="center">[\s\S]*<picture>[\s\S]*\/docs\/assets\/readme\/[\s\S]*<\/p>\s*$/u.test(node.value)) {
      context.removeNode(node);
    }
  },
});
