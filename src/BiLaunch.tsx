import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChartNoAxesCombined } from "lucide-react";
import type { BiSource } from "./biData";

const Dashboard = lazy(() => import("./BiDashboard"));

export function BiLaunch({ source, disabled, snapshot }: { source: BiSource; disabled?: boolean; snapshot: object }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState<{ snapshot: object; source: BiSource } | null>(null);
  useEffect(() => {
    if (open && open.snapshot !== snapshot) setOpen(null);
  }, [open, snapshot]);
  if (!source.columns.length) return null;
  return <>
    <button ref={trigger} type="button" className="secondary small" aria-haspopup="dialog" disabled={disabled}
      onClick={() => setOpen({ snapshot, source })} title="조회 결과를 차트로 분석합니다">
      <ChartNoAxesCombined size={14} aria-hidden /> 대시보드
    </button>
    {open && open.snapshot === snapshot && createPortal(<Suspense fallback={null}>
      <Dashboard source={open.source} close={() => {
        setOpen(null);
        requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
      }} />
    </Suspense>, document.body)}
  </>;
}
