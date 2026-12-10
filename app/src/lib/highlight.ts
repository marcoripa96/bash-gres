import { codeToHtml } from "shiki";

export async function highlight(code: string, lang = "typescript") {
  return codeToHtml(code, {
    lang,
    theme: "vitesse-dark",
  });
}
