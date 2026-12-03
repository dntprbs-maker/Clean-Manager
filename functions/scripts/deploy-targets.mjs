import { execFileSync } from 'node:child_process';
import { deploymentTargets, resolveFunctionTargets } from '../lib/deployTargets.js';
async function printTargets(plan) {
  const exports = plan.split(',').includes('functions') ? await import('../index.js') : {};
  console.log(resolveFunctionTargets(plan, exports));
}
const [before,after]=process.argv.slice(2);
if(!/^[0-9a-f]{40}$/.test(before||'')||!/^[0-9a-f]{40}$/.test(after||'')) {
  // A missing/initial push baseline cannot safely infer a smaller scope.
  await printTargets('functions,firestore:rules,firestore:indexes');
} else {
  const git=(...args)=>execFileSync('git',args,{encoding:'utf8'});
  let plan;
  try {
    const files=git('diff','--name-only',before,after).trim().split('\n');
    const index=git('diff','--unified=0',before,after,'--','functions/index.js');
    const productionConfig=ref=>{const d=JSON.parse(git('show',ref+':firebase.json'));delete d.emulators;return JSON.stringify(d);};
    const plannerChanged = files.includes('functions/scripts/deploy-targets.mjs')
      || files.includes('functions/lib/deployTargets.js');
    plan = plannerChanged ? 'functions,firestore:rules,firestore:indexes'
      : deploymentTargets(files,index,productionConfig(before)===productionConfig(after));
  } catch { plan = 'functions,firestore:rules,firestore:indexes'; }
  await printTargets(plan);
}
