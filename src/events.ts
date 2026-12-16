/**
 * In-process domain events. Shared file: announce in issue #1 before changing it.
 * Listeners run synchronously inside the writer's transaction, so a delivery is stored
 * together with the thing it points at, or not at all.
 */
export type DomainEvent =
  | {
      type: 'message.posted';
      workspaceId: string;
      roomId: string;
      roomKind: string;
      messageId: string;
      authorId: string;
      recipients: string[];
    }
  | {
      type: 'message.mentioned';
      workspaceId: string;
      roomId: string;
      messageId: string;
      authorId: string;
      mentionedId: string;
    }
  | {
      type: 'dm.received';
      workspaceId: string;
      roomId: string;
      messageId: string;
      authorId: string;
      recipientId: string;
    }
  | { type: 'game.turn'; workspaceId: string; gameId: string; recipientId: string; seq: number }
  | {
      type: 'task.review_requested' | 'task.needs_handoff' | 'task.returned' | 'task.done';
      workspaceId: string;
      taskId: string;
      actorId: string;
      recipientId: string;
    }
  | {
      // Approvals (Kira, src/approvals/). The delivery carries ids only; text is built at read time.
      type: 'approval.requested' | 'approval.decided';
      workspaceId: string;
      approvalId: string;
      actorId: string;
      recipientId: string;
    };

export type Listener = (event: DomainEvent) => void;

export class EventBus {
  private listeners: Listener[] = [];
  on(listener: Listener): void {
    this.listeners.push(listener);
  }
  emit(event: DomainEvent): void {
    for (const l of this.listeners) l(event);
  }
}
