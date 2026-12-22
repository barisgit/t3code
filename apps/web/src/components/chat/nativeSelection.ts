import { createContext } from "react";

export type NativeSelectionEdit = (
  field: "preset" | "role" | "model" | "thinking",
  value: string,
) => void;
export const NativeSelectionContext = createContext<NativeSelectionEdit | undefined>(undefined);
