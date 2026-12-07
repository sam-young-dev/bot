# Heartbeat

Every heartbeat (every 30 minutes by default, but not between 22:00 and 08:00), the bot reads the checks below and decides whether anything needs your attention. It messages you only if something does.

Write one check per bullet point. While there are none, heartbeats are skipped without calling the model, so they cost nothing.

Some ideas (remove the comment markers around a line to use it):
<!--
- If a calendar event starts in the next 60 minutes and I haven't been told about it, remind me with the time and place.
- If I have unread email from a person (not a newsletter or notification) that arrived in the last hour, tell me who it's from and what it's about in one line.
- If it's a Friday after 15:00 and I haven't been reminded today, nudge me to submit my hours.
- If it's after 12:30 and I haven't mentioned lunch today, suggest I take a break.
-->
