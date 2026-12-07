# Decisions: STA-148

### STA-148 · intake · 2026-12-07 13:41

- Question: Where does the feature's pipeline state live, given that starkeep-core has no `feature-pipeline-coordinator` project profile?
- Alternatives: a feature folder `pipeline/sta-148/` on the feature branch; a folder outside the repository, as earlier STA-95 work did.
- Choice: `pipeline/sta-148/` on the feature branch, because the skill's default keeps state with the branch, so another operator gets it from one fetch. The owner decides before step 7 whether the folder merges into main or stays out of main's history.
- Cost to reverse: low; moving the folder is one commit.
- Tags: pipeline, assumption
