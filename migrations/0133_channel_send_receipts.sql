-- phase: expand
-- The frame can recover only its own confirmed send after a dropped socket. The receipt is
-- inserted in the message's transaction and never leaves the private acknowledgement path.
CREATE TABLE channel_send_receipts (
    channel_user_id bigint NOT NULL,
    user_id bigint NOT NULL,
    send_id uuid NOT NULL,
    message_id bigint NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
    PRIMARY KEY (channel_user_id, user_id, send_id)
);
CREATE INDEX channel_send_receipts_message ON channel_send_receipts (message_id);
