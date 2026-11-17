/* LLM connection layer (filled in by the next commit). */
export async function makeTranslator() {
  return { async translate() { throw { code: "unavailable" }; } };
}
