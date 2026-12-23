import { describe, expect, it } from "vitest";
import { splitIntoMessages, typingDelayMs } from "@/lib/message-split";

describe("envío en varios mensajes", () => {
  it("cada bloque separado por una línea --- es un mensaje; los renglones en blanco quedan dentro", () => {
    expect(splitIntoMessages("Hola!, estamos para asistirte\n---\n¿Qué área te interesa?\n---\n*Ficha*\n\nDetalle.\n• uno")).toEqual(["Hola!, estamos para asistirte", "¿Qué área te interesa?", "*Ficha*\n\nDetalle.\n• uno"]);
  });
  it("sin --- es un solo mensaje; ignora espacios, \\r y guiones dentro del texto", () => {
    expect(splitIntoMessages("a\n\nb")).toEqual(["a\n\nb"]);
    expect(splitIntoMessages("a\r\n  ---  \r\nb - c --- d")).toEqual(["a", "b - c --- d"]);
  });
  it("lo que pasa del máximo se une al último mensaje", () => {
    expect(splitIntoMessages("1\n---\n2\n---\n3\n---\n4", 3)).toEqual(["1", "2", "3\n\n4"]);
  });
  it("la pausa crece con el largo y tiene tope", () => {
    expect(typingDelayMs("hola")).toBe(1280);
    expect(typingDelayMs("x".repeat(1000))).toBe(4000);
  });
});
