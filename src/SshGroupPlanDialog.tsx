import { useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, RotateCcw } from "lucide-react";
import { Dialog } from "./Dialog";
import type { SshProfile } from "./ssh-profile-types";
import { moveSshGroupStep, type SshGroupStep } from "./sshGroupPlan";
import "./sshGroupPlan.css";

export function SshGroupPlanDialog({ profiles, initial, remembered, onSave, onClose }: {
  profiles: SshProfile[];
  initial: SshGroupStep[];
  remembered: boolean;
  onSave: (steps: SshGroupStep[], remember: boolean) => boolean;
  onClose: () => void;
}) {
  const description = useId();
  const [steps, setSteps] = useState(initial);
  const [remember, setRemember] = useState(remembered);
  const [saveError, setSaveError] = useState(false);
  const moved = useRef<HTMLButtonElement | null>(null);
  const byId = new Map(profiles.map(profile => [profile.id, profile]));
  const changed = steps.length !== profiles.length || steps.some(step => !byId.has(step.id));

  useLayoutEffect(() => {
    const button = moved.current;
    if (!button) return;
    moved.current = null;
    const target = button.disabled ? button.parentElement?.querySelector<HTMLButtonElement>("button:enabled") : button;
    target?.focus({ preventScroll: true });
    button.closest("li")?.scrollIntoView({ block: "nearest" });
  }, [steps]);

  function edit(next: SshGroupStep[]) {
    setSaveError(false);
    setSteps(next);
  }

  function apply() {
    if (onSave(steps, remember)) onClose();
    else setSaveError(true);
  }

  return <Dialog title="SSH 접속 순서" className="ssh-group-plan" describedBy={description}
    busy={false} interceptEscape onClose={onClose}>
    <div className="ssh-group-plan-body">
      <p id={description}>위에서부터 차례로 접속합니다. 선행 연결의 탭을 열지 않으면 해당 서버를 건너뜁니다.</p>
      <div className="ssh-group-plan-columns" aria-hidden>
        <span>순서</span><span>연결 {steps.length}개</span><span>선행 연결</span><span>이동</span>
      </div>
      <ol aria-label="SSH 연결 목록">
        {steps.map((step, index) => {
          const profile = byId.get(step.id);
          if (!profile) return null;
          const previous = steps.slice(0, index);
          return <li key={step.id}>
            <span className="ssh-group-plan-number">{index + 1}</span>
            <div className="ssh-group-plan-profile">
              <strong>{profile.name}</strong>
              <span className={"environment " + profile.environment.toLowerCase()}>{profile.environment}</span>
            </div>
            <div className="ssh-group-plan-condition">
              <span aria-hidden>선행 연결</span>
              <select aria-label={profile.name + " 선행 연결"} disabled={!previous.length} value={step.after ?? ""}
                title={step.after ? byId.get(step.after)?.name : undefined}
                onChange={event => {
                  const after = event.currentTarget.value;
                  edit(steps.map(item => item.id !== step.id ? item : after ? { id: step.id, after } : { id: step.id }));
                }}>
                <option value="">없음</option>
                {previous.map(({ id }) => <option key={id} value={id}>{byId.get(id)?.name}</option>)}
              </select>
            </div>
            <div className="ssh-group-plan-move">
              {([-1, 1] as const).map(offset => {
                const next = moveSshGroupStep(steps, index, offset);
                const Icon = offset === -1 ? ArrowUp : ArrowDown;
                const label = profile.name + (offset === -1 ? " 위로 이동" : " 아래로 이동");
                const blocked = !next && steps[index + offset];
                return <button key={offset} className="icon-button" type="button" aria-label={label} disabled={!next}
                  title={blocked ? "선행 연결을 먼저 열 수 있도록 순서를 유지하세요." : label}
                  onClick={event => {
                    if (!next) return;
                    moved.current = event.currentTarget;
                    edit(next);
                  }}><Icon size={15} aria-hidden /></button>;
              })}
            </div>
          </li>;
        })}
      </ol>
    </div>
    <div className="ssh-group-plan-footer">
      {(saveError || changed) && <p className="form-error" role="alert">
        {changed ? "연결 목록이 달라졌습니다. 기본 순서로 다시 설정하세요." : "접속 순서를 저장하지 못했습니다. 다시 시도하세요."}
      </p>}
      <label><input type="checkbox" checked={remember} onChange={event => {
        setRemember(event.currentTarget.checked); setSaveError(false);
      }} />이 조합의 순서 기억</label>
      <button type="button" className="secondary small" title="선행 조건을 지우고 기본 순서로 되돌립니다."
        onClick={() => edit(profiles.map(({ id }) => ({ id })))}>
        <RotateCcw size={13} aria-hidden />기본 순서
      </button>
      <button type="button" className="secondary" onClick={onClose}>취소</button>
      <button type="button" className="primary" disabled={changed} onClick={apply}>적용</button>
    </div>
  </Dialog>;
}
