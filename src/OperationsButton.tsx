import { createContext, useContext } from "react";
import { Activity } from "lucide-react";

export const OperationsContext = createContext<(() => void) | null>(null);

export function OperationsButton() {
  const open = useContext(OperationsContext);
  if (!open) return null;

  return <button type="button" className="secondary small" aria-haspopup="dialog" onClick={open}>
    <Activity size={14} aria-hidden />작업 현황
  </button>;
}
