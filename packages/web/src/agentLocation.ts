import { agentPageHref as withAgentPage } from '@brew/core/agent-page-href';

export function agentPageHref(href: string, current = new URL(location.href)): string {
  return withAgentPage(href, current);
}
