# Manage chains with /chain

The `/chain` overlay lets you create, edit, reorder, select, reset and delete chains without editing JSON.

The search box has focus when it opens: type to filter chains by name or model. Each row shows the chain's badges (`selected`, `ready`, `retry 1/2`, `on step 2`, `N skipped`, `exhausted` or `changed`) and its steps in order, with the active step highlighted.

| Key           | List                                | Chain editor                             |
| ------------- | ----------------------------------- | ---------------------------------------- |
| `↑`/`↓`       | Move                                | Move between the name and steps          |
| `Enter`       | Select the chain for this session   | Replace the step via the model picker    |
| `^E` / `^N`   | Edit the chain / create a chain     | `^N` (or `a`) adds a step after this one |
| `Shift+↑`/`↓` |                                     | Reorder the step                         |
| `x`/`Delete`  |                                     | Remove the step                          |
| `^R`          | Reset the chain on this idle branch |                                          |
| `^D`          | Delete the chain (asks to confirm)  |                                          |
| `^S`          |                                     | Validate and save                        |
| `Esc`         | Close                               | Back; asks again if edits are unsaved    |

## Model picker

The picker lists the same models as Pi's `/model`: the ones in this session's `--models` or `enabledModels` scope or, with no scope set, the ones Pi has a login for. A **Providers** column on the left narrows the list to one provider and shows how many of its models match the search. In frames narrower than 72 columns it becomes a single `Provider` row above the search, with the same keys.

| Key     | Model picker                                                         |
| ------- | -------------------------------------------------------------------- |
| `←`/`→` | Move between the provider column and the model list                  |
| `↑`/`↓` | Move within the focused column (the model list follows the provider) |
| Typing  | Edit the search; focus returns to the model list                     |
| `Enter` | From Providers, go to the models; on a model, open the effort strip  |
| `Esc`   | Close the effort strip, then leave the picker                        |

The effort strip offers only the efforts that the model supports and the session scope allows. A scope such as `anthropic/*:high` offers only `high`. `←`/`→` choose one and `Enter` adds it.

Virtual models, models with unknown limits and targets already in the chain stay visible with a reason but can't be picked. You can add a scoped model that has no login, but the chain skips it until you log in. If a chain already has a step outside the session scope, the editor marks it, and the chain won't run until you fix it.

## Saving

Saving checks the chain (name, at least one step, no duplicates or virtual targets) and writes `model-chain.json` in one step, readable only by you. It keeps the file's other settings, and won't overwrite a file that changed on disk since you opened `/chain`.

Saving, resetting and deleting need an idle session. You can't rename or delete the selected chain, so select another model first. Deleting the last chain removes the file, unless it still holds `fallbacks`.
