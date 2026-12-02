-- messages_chat (001) and messages_chat_order (004) are the same index on (chat_id, id).
-- One is enough; the copy only slows writes and takes space.
drop index if exists messages_chat_order;
