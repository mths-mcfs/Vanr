// The control center's cards that live inside a conversation, for the chat area to place under the
// message that carries them. Each one takes the workspace, the signed-in person (`useMe`) and the
// names (`useDirectory`) from shared.tsx. Each is a compact group of the shared blocks; their styles
// come along, so a conversation opened before the control area still draws them right.
import "../../styles/control.css";

export { ActionReceipt } from "./actions/Receipt.tsx";
export { ApprovalCard } from "./approvals/ApprovalCard.tsx";
export { ConnectorScopeCard } from "./cards/ConnectorScope.tsx";
export { ConnectorTaskCardView } from "./cards/ConnectorTask.tsx";
export { QuestionCard } from "./cards/Question.tsx";
export { ProposalCard } from "./proposals/ProposalCard.tsx";
export { useDirectory, useMe } from "./shared.tsx";
