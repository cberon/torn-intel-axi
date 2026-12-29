import { encode } from "@toon-format/toon";

export const toon = (value: unknown): string => encode(value);
