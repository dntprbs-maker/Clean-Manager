import { useState } from 'react';
import { pastMonths, setPastMonths } from '../../lib/cacheWindow';
import { pruneScheduleCache } from '../../lib/scheduleCache';

export function CachePreference() {
  const [months, setMonths] = useState(pastMonths);
  const [error, setError] = useState(false);
  return <div className="px-5 py-3 text-sm">
    <label className="flex items-center justify-between gap-2 text-gray-700">
      일정 임시 저장
      <select className="rounded border bg-white p-1" value={months} onChange={event=>{
        try {
          const value=Number(event.target.value);
          setPastMonths(value);
          setMonths(value);
          setError(false);
          void pruneScheduleCache();
        } catch { setError(true); }
      }}>
        <option value={1}>과거 1개월</option>
        <option value={3}>과거 3개월</option>
      </select>
    </label>
    <p className="mt-1 text-xs text-gray-500">이 기기에 미래 3개월까지 저장합니다. 범위 밖의 일정은 온라인에서 조회할 수 있습니다. 원본은 유지됩니다.</p>
    {error && <p role="alert">기기의 저장 권한을 확인해 주세요.</p>}
  </div>;
}
