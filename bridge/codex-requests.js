import { readElicitation } from './doubao-elicitation.js';

const options = [
  { optionId:'decline', kind:'reject_once' },
  { optionId:'accept', kind:'allow_once' },
];

function permission(tool, respond = decision => ({ decision })) {
  return {
    kind:'permission', data:{ tool, options },
    answer:({ outcome, optionId }) => respond(outcome !== 'selected' ? 'cancel'
      : optionId === 'accept' ? 'accept' : 'decline'),
  };
}

function userInput(questions) {
  // Secret answers cannot safely use the ordinary text field or reply history.
  if (!questions?.length || questions.some(q => q.isSecret ||
      q.options && new Set(q.options.map(o => o.label)).size !== q.options.length))
    return { result:{ answers:{} } };
  const fields = questions.map((q, index) => {
    const key = String(index);
    const field = { key, title:q.question, required:true, minLength:1, maxLength:2000 };
    if (q.options?.length) {
      field.options = q.options.map(({ label, description }) => ({ value:label, title:label, description }));
      if (q.isOther) field.custom = { key:key + ':text', title:'自己填写', minLength:1, maxLength:2000 };
    }
    return field;
  });
  return {
    kind:'question', data:{ fields },
    answer:({ action, content }) => ({
      answers:action === 'accept' ? Object.fromEntries(questions.map(({ id }, i) =>
        [id, { answers:[content[i] ?? content[i + ':text']] }])) : {},
    }),
  };
}

const elicitation = (action, content = null) => ({ action, content, _meta:null });

function mcpRequest({ mode, message, requestedSchema:schema, serverName, _meta }) {
  const decline = { result:elicitation('decline') };
  if (mode !== 'form' || schema?.type !== 'object' || !message?.trim() ||
      _meta?.codex_approval_kind && _meta.codex_approval_kind !== 'mcp_tool_call') return decline;
  const props = schema.properties;
  // A fieldless form asks for explicit consent. Never echo persistence metadata.
  if (props && typeof props === 'object' && !Array.isArray(props) && !Object.keys(props).length && !schema.required?.length) {
    const title = [serverName, _meta?.tool_name].filter(Boolean).join(' / ');
    const display = _meta?.tool_params_display;
    // Preserve MCP arguments as display text; `command` and `path` have special
    // meanings to the local command and file cards.
    const rawInput = typeof display === 'string' ? display : JSON.stringify(display, null, 2);
    return permission({ title, description:message, rawInput },
      action => elicitation(action, action === 'accept' ? {} : null));
  }
  const data = readElicitation(message, schema);
  if (!data) return decline;
  return { kind:'question', data, answer:({ action, content }) => elicitation(action, content) };
}

// Only grant what the existing one-shot permission card describes.
export function codexRequest({ method, params }, item) {
  switch (method) {
    case 'item/commandExecution/requestApproval':
      if (!params.command?.trim() || params.networkApprovalContext || params.additionalPermissions ||
          params.availableDecisions && !params.availableDecisions.includes('accept') ||
          params.kind && params.kind !== 'command') return { result:{ decision:'decline' } };
      return permission({ title:'shell', description:[params.cwd, params.reason].filter(Boolean).join('\n'),
        rawInput:{ command:params.command } });
    case 'item/fileChange/requestApproval':
      if (params.grantRoot || item?.type !== 'fileChange' || item.id !== params.itemId || !item.changes?.length)
        return { result:{ decision:'decline' } };
      return permission({ title:'edit', description:params.reason, rawInput:item.changes });
    case 'item/permissions/requestApproval':
      return { result:{ permissions:{}, scope:'turn' } };
    case 'item/tool/requestUserInput':
      return userInput(params.questions);
    case 'mcpServer/elicitation/request':
      return mcpRequest(params);
  }
}
