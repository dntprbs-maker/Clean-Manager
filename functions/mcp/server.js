import { withReadUsage, identifyProgramReadUsage } from "./lib/readUsage.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerEventTools } from "./tools/events.js";
import { registerEmployeeTools } from "./tools/employees.js";
import { registerTeamTools } from "./tools/teams.js";
import { registerFinanceTools, registerMemoTools } from "./tools/finance.js";
import { SCOPES, hasScope } from "./lib/agents.js";
import { err } from "./lib/toolResult.js";

// 도구별 필요 권한. 여기 없는 도구(직원·팀 관리)는 전부 admin 권한이 필요하다.
export const TOOL_SCOPES = {
  get_settlement_memo: SCOPES.ADMIN,
  set_settlement_memo: SCOPES.ADMIN,
  get_event_finance: SCOPES.FINANCE_READ,
  set_event_finance: SCOPES.FINANCE_WRITE,
  attach_event_photos: SCOPES.WRITE,
  replace_event_photo: SCOPES.WRITE,
  remove_event_photo: SCOPES.WRITE,
  export_hub_changes: SCOPES.READ,
  export_hub_events: SCOPES.READ,
  list_events: SCOPES.READ,
  search_events: SCOPES.READ,
  get_event: SCOPES.READ,
  list_teams: SCOPES.READ,
  create_event: SCOPES.WRITE,
  update_event: SCOPES.WRITE,
  delete_event: "events:delete",
  request_event_deletion: SCOPES.DELETE_REQUEST,
};

const companyTools = new Map([
  ['list_events', SCOPES.READ], ['search_events', SCOPES.READ], ['get_event', SCOPES.READ],
  ['create_event','events:create'], ['update_event','events:update'],
  ['attach_event_photos','events:update'], ['replace_event_photo','events:update'],
  ['remove_event_photo','events:update'], ['delete_event','events:delete'],
]);

// 요청마다 새 McpServer 인스턴스를 만든다 (stateless 모드 — Cloud Functions 인스턴스가
// 여러 개/휘발성이라 세션을 유지하지 않는 편이 단순하고 안전함).
// agent: 인증 단계에서 확인된 AI(누구인지·권한). 권한 없는 도구는 목록에서도 숨긴다.
export function createMcpServer(companyId, agent) {
  const server = new McpServer({ name: "clean-manager", version: "1.4.0" }, { capabilities: {} });
  const register = server.registerTool.bind(server);
  server.registerTool = (name, config, handler) => {
    if (!agent?.managed && name === "delete_event" && !["dexd", "jian"].includes(agent?.agentId)) return undefined;
    if (agent?.managed && (agent.companyId !== companyId ||
        !companyTools.has(name))) return undefined;
    const need = agent?.managed ? companyTools.get(name) : TOOL_SCOPES[name] || SCOPES.ADMIN;
    if (!hasScope(agent, need)) return undefined;
    return register(name, config, withReadUsage("mcp", async (args, extra) => {
      identifyProgramReadUsage({ companyId, agent, operation: name });
      if (!hasScope(agent, need)) return err(`권한이 없습니다 (${need}).`);
      if (agent?.managed && args?.eventId?.includes('/')) return err('일정 번호를 확인하세요.');
      return handler(args, { ...extra, agent });
    }));
  };
  registerEventTools(server, companyId);
  registerFinanceTools(server, companyId);
  registerMemoTools(server, companyId);
  registerEmployeeTools(server, companyId);
  registerTeamTools(server, companyId);
  return server;
}

