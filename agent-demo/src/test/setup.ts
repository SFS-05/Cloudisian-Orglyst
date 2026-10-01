import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

afterEach(cleanup);

Object.defineProperty(Element.prototype, "scrollIntoView", { value: () => undefined });
Object.defineProperty(globalThis.navigator, "clipboard", { value: { writeText: vi.fn() }, configurable: true });
