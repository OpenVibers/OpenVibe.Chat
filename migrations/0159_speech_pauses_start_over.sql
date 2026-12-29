-- phase: migrate
-- Every pause kept until now came from an answer that said "allowance spent" while nothing was spent (12-28: cloud voices were
-- not among what free use may take; OpenVibe.AI gives them their own share and cap now). They start over.
DELETE FROM chat_speech_allowance;
