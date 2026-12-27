import { useEffect, useState } from "react";
import { Activity, Clock3, Database, History } from "lucide-react";
import { Dialog } from "./Dialog";
import { age, clock, type Attempt, type DatasetMetrics, type Reading } from "./biRefresh";
import type { useBiDataset } from "./useBiDataset";
import "./biRefresh.css";

const labels = { open: "열기", manual: "수동", auto: "자동" };
const outcomes = { completed: "완료", cancelled: "중단 확인", discarded: "결과 폐기", timed_out: "시간 초과", failed: "실패" };
const format = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 3 });
const number = (n: number | null) => n === null ? "—" : format.format(n);
const date = new Intl.DateTimeFormat("ko-KR", { dateStyle: "short", timeStyle: "medium" });
const time = new Intl.DateTimeFormat("ko-KR", { hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const budget = 8 * 1024 * 1024;

function Since({ reading }: { reading: Reading }) {
  const [now, update] = useState(clock);
  useEffect(() => {
    const timer = window.setInterval(() => update(clock()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.floor(age(reading, now) / 1000);
  if (!Number.isFinite(seconds)) return <>시계 변경 감지</>;
  if (seconds < 1) return <>방금</>;
  return <>{seconds < 60 ? seconds + "초" : seconds < 3600 ? number(Math.floor(seconds / 60)) + "분"
    : number(Math.floor(seconds / 3600)) + "시간"} 전</>;
}

function budgetLabel(bytes: number) {
  return bytes < 1024 ? number(bytes) + " B" : bytes < 1024 * 1024
    ? number(Math.round(bytes / 1024 * 10) / 10) + " KiB" : number(Math.round(bytes / 1024 / 1024 * 100) / 100) + " MiB";
}

function guidance(duration: number, m?: DatasetMetrics) {
  if (!m) return "";
  if (m.rows_read >= 8000 || (m.dataset_bytes ?? 0) >= budget * 0.8)
    return "전체 조회 한도의 80% 이상을 사용했습니다. 원본에서 불필요한 열을 빼거나 조회 기간을 줄이세요.";
  if (duration < 2000) return "";
  if (m.elapsed_micros < duration * 500)
    return "SQLite 실행 외 단계가 전체 시간의 절반 이상입니다. 연결 상태를 확인하고 반환할 행과 열을 줄여 보세요.";
  if (m.fullscan_steps) return "전체 스캔이 발생했습니다. 원본 SQL의 실행 계획에서 필터와 인덱스 사용 여부를 확인하세요.";
  if (m.sort_operations) return "정렬 작업이 있습니다. 원본 SQL의 실행 계획에서 정렬 조건과 인덱스를 확인하세요.";
  return "조회에 2초 이상 걸렸습니다. 원본 SQL의 실행 계획을 살펴보거나 자동 갱신 간격을 늘려 보세요.";
}

function Performance({ attempt }: { attempt: Attempt }) {
  const { duration, metrics: m } = attempt;
  const tip = guidance(duration, m);
  const bytes = m?.dataset_bytes;
  return <>
    <dl className="bi-timing">
      <div><dt>전체 시간</dt><dd>{number(duration)} ms</dd></div>
      <div><dt>SQLite 실행</dt><dd>{m ? number(m.elapsed_micros / 1000) + " ms" : "—"}</dd></div>
      <div><dt>결과 예산</dt><dd title={bytes === undefined ? undefined : number(bytes) + " B"}>
        {bytes === undefined ? "—" : <>{budgetLabel(bytes)} <small>/ 8 MiB</small></>}</dd></div>
    </dl>
    {m && <dl className="bi-workload">
      <div><dt>전체 스캔 단계</dt><dd>{number(m.fullscan_steps)}</dd></div>
      <div><dt>정렬 작업</dt><dd>{number(m.sort_operations)}</dd></div>
      <div><dt>자동 인덱스 추가 행</dt><dd>{number(m.autoindex_rows)}</dd></div>
      <div><dt>가상 머신 단계</dt><dd>{number(m.vm_steps)}</dd></div>
    </dl>}
    {tip && <p className="bi-advice">{tip}</p>}
    <p className="bi-metric-note">전체 시간은 요청부터 분석 데이터 준비까지입니다. 결과 예산은 마스킹 후 조회 결과에 사용한 용량입니다.</p>
  </>;
}

function Recent({ entries }: { entries: Attempt[] }) {
  return <section>
    <h3><History size={15} aria-hidden />최근 조회 <small>최대 8건 · {zone}</small></h3>
    <div className="bi-attempts">
      <table aria-label="최근 조회"><thead>
        <tr><th>완료 시각</th><th>방식</th><th>상태</th><th>결과 행</th><th>전체 시간</th></tr>
      </thead>
      <tbody>{entries.map((item, i) => <tr key={i}>
        <td title={date.format(item.at)}>{time.format(item.at)}</td><td>{labels[item.trigger]}</td>
        <td data-warn={item.status !== "completed"}>{outcomes[item.status]}</td>
        <td>{item.metrics ? number(item.metrics.rows_read) : "—"}</td>
        <td data-warn={item.duration >= 2000}>{number(item.duration)} ms</td>
      </tr>)}</tbody></table>
    </div>
  </section>;
}

export function BiRefreshDialog({ state, cacheable, close }: {
  state: ReturnType<typeof useBiDataset>; cacheable: boolean; close: () => void;
}) {
  const { current, ttl, cached, stale, reused } = state.results!;
  const { data, attempt } = current;
  const label = data.scope === "dataset" ? reused ? "캐시에서 불러옴" : "전체 조회" : "화면 복사본";
  const failure = state.error && state.history[0];
  return <Dialog title="조회 진단" className="bi-refresh" busy={false} onClose={close}>
    <div className="bi-refresh-details">
      <section>
        <h3><Activity size={16} aria-hidden />{label} · {number(data.rows.length)}행
          <small data-warn={stale || !!failure}>{failure ? "이전 결과 · " : stale ? "오래된 결과 · " : ""}<Since reading={current} /></small>
        </h3>
        <p className="bi-timestamp"><Clock3 size={13} aria-hidden />{attempt ? "조회" : "복사"} {date.format(data.captured)} · {zone}</p>
        {failure && <p className="bi-advice" role="status">{failure.status === "timed_out"
          ? "최근 조회가 10초 제한을 초과했습니다. 조건을 좁히거나 실행 계획을 확인하세요."
          : "최근 조회 결과를 적용하지 못했습니다."} 현재 표시된 데이터의 통계입니다.</p>}
        {!!state.interval && <p className="bi-metric-note">진단 창을 닫으면 자동 갱신을 재개합니다.</p>}
        {attempt ? <Performance attempt={attempt} /> :
          <p className="bi-metric-note">결과 표에서 가져온 행입니다. 전체 조회를 실행하면 SQLite 실행 통계를 볼 수 있습니다.</p>}
      </section>
      {cacheable && <section>
        <div className="bi-cache-option">
          <h3><Database size={15} aria-hidden />조회 결과 캐시</h3>
          <select aria-label="조회 결과 캐시" value={ttl} onChange={e => state.setLifetime(Number(e.target.value))}>
            <option value={0}>사용 안 함</option>
            {[60, 300, 900].map(seconds => <option key={seconds} value={seconds}>{seconds / 60}분</option>)}
          </select>
        </div>
        <p className="bi-metric-note">이 창에서만 마지막 전체 조회를 보관합니다. 현재 페이지나 선택한 행에서 ‘캐시 사용’으로 돌아올 수 있습니다. 새로고침은 항상 원본을 조회합니다.</p>
        {!!ttl && <p className="bi-cache-until" role="status">{cached
          ? "사용 기한 " + date.format(cached.data.captured + ttl * 1000) : "다음 전체 조회부터 보관합니다."}</p>}
      </section>}
      {!!state.history.length && <Recent entries={state.history} />}
    </div>
  </Dialog>;
}
