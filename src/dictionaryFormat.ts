export const dictionaryFormats = {
  pdf: { label: "PDF", extension: "pdf" },
  html: { label: "HTML", extension: "html" },
  markdown: { label: "Markdown", extension: "md" },
  csv: { label: "CSV", extension: "csv" },
} as const;

export type DictionaryFormat = keyof typeof dictionaryFormats;

export function dictionaryPath(path: string, format: DictionaryFormat) {
  return path.replace(/\.(pdf|html|md|csv)$/i, `.${dictionaryFormats[format].extension}`);
}
