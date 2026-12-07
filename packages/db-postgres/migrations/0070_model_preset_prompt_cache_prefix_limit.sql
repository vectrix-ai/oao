-- Allow a model preset to raise or tune the maximum length of a session's
-- shared prompt cache prefix (`promptCache.prefixChars`), in JavaScript string
-- length (UTF-16 code units). A null value keeps OAO's 400,000-character
-- default. Also widen `oao.session_prompt_caches.initial_prefix_chars` to the
-- same 2,000,000-character upper bound so sessions accepted under a preset
-- override can be stored.

ALTER TABLE oao.model_preset_limits
  ADD COLUMN max_prompt_cache_prefix_chars integer
    CONSTRAINT model_preset_limits_max_prompt_cache_prefix_chars_range
      CHECK (max_prompt_cache_prefix_chars BETWEEN 1 AND 2000000);

ALTER TABLE oao.session_prompt_caches
  DROP CONSTRAINT session_prompt_caches_prefix_bounded,
  ADD CONSTRAINT session_prompt_caches_prefix_bounded
    CHECK (initial_prefix_chars BETWEEN 0 AND 2000000);
