const preference='clean-manager-past-months';
export function pastMonths() {
  try { return localStorage.getItem(preference)==='1'?1:3; }
  catch { return 3; }
}
export function setPastMonths(value) {
  localStorage.setItem(preference,String(value));
}
export function insideWindow(key, now=Date.now(), past=pastMonths()) {
  try {
    const [version,,, ,full,ranges,pins]=JSON.parse(key);
    if(version!=='calendar-v2'||full||pins||!ranges.length) return false;
    const today=new Date(now+9*3600000);
    const shift=n=>{
      const year=today.getUTCFullYear(), month=today.getUTCMonth()+n;
      const last=new Date(Date.UTC(year,month+1,0)).getUTCDate();
      return new Date(Date.UTC(year,month,Math.min(last,today.getUTCDate()))).toISOString().slice(0,10);
    };
    const min=shift(-past),max=shift(3);
    return ranges.every(({from,to})=>from>=min && to<=max && from<=to);
  } catch { return false; }
}
