import { readFileSync } from "node:fs";

// PreInvocation recebe também o texto da conversa. Inspecione só o modelo, sem logs.
let model;
try {
  const { modelName } = JSON.parse(readFileSync(0, "utf8"));
  if (typeof modelName === "string") model = modelName.trim();
} catch {
  // Sem identificação confiável, interrompa antes de consumir a chamada.
}

if (model && !/opus/i.test(model)) {
  process.stdout.write("{}");
} else {
  const userMessage = model
    ? "Opus está bloqueado no Antigravity. Selecione Gemini Helium, Neon, Carbon ou Hydrogen."
    : "O Antigravity não identificou o modelo. Confira a seleção de Gemini antes de continuar.";
  process.stdout.write(
    JSON.stringify({
      terminationBehavior: "terminate",
      injectSteps: [{ errorMessage: { userMessage } }],
    }),
  );
}
