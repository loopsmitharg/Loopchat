import { describe, expect, it } from "vitest";
import { splitIntoMessages, typingDelayMs } from "@/lib/message-split";

describe("envío en varios mensajes", () => {
  it("cada bloque separado por una línea en blanco es un mensaje; las líneas simples quedan juntas", () => {
    expect(splitIntoMessages("Hola, soy Alex\n\n¿Qué área te interesa?\n\n*Ficha*\n• uno\n• dos")).toEqual(["Hola, soy Alex", "¿Qué área te interesa?", "*Ficha*\n• uno\n• dos"]);
  });
  it("sin líneas en blanco es un solo mensaje; ignora espacios y \\r", () => {
    expect(splitIntoMessages("a\nb")).toEqual(["a\nb"]);
    expect(splitIntoMessages("a\r\n \r\n\n\nb  ")).toEqual(["a", "b"]);
  });
  it("lo que pasa del máximo se une al último mensaje", () => {
    expect(splitIntoMessages("1\n\n2\n\n3\n\n4", 3)).toEqual(["1", "2", "3\n\n4"]);
  });
  it("la pausa crece con el largo y tiene tope", () => {
    expect(typingDelayMs("hola")).toBe(1280);
    expect(typingDelayMs("x".repeat(1000))).toBe(4000);
  });
});
