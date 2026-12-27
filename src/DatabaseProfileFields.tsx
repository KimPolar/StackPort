import { useId, type ReactNode } from "react";
import { FolderOpen } from "lucide-react";
import "./databaseProfileDialog.css";

export function DatabaseProfileFields({ disabled, children }: { disabled: boolean; children: ReactNode }) {
  // Scroll outside the fieldset so Chromium keeps the heading and actions in view when focusing a field.
  return <div className="database-profile-scroll">
    <fieldset className="postgres-profile-fields" disabled={disabled}>{children}</fieldset>
  </div>;
}

export function DatabaseCertificateField({ value, onChange, onChoose, label = "CA 인증서 경로 (선택)",
  chooseLabel = "CA 인증서 파일 선택", required = false }: {
  value: string | null; onChange: (value: string) => void; onChoose: () => void;
  label?: string; chooseLabel?: string; required?: boolean;
}) {
  const id = useId();
  return <div className="field">
    <label htmlFor={id}>{label}</label>
    <span className="file-input">
      <input id={id} required={required} spellCheck={false} value={value ?? ""} onChange={event => onChange(event.target.value)} />
      <button type="button" className="secondary" aria-label={chooseLabel} onClick={onChoose}>
        <FolderOpen size={15} aria-hidden />파일 선택
      </button>
    </span>
  </div>;
}
