// Ways to delete much at once, or later and by itself. Each is off until it had a review of its own: then
// nothing offers it, and nothing in the engine runs for it.
export const offered = {
  /** Chats go so many days after their last message. */
  autoDelete: false,
  /** All chats go into the bin. */
  binAll: false,
  /** All chats are deleted. */
  deleteAll: false,
  /** All that is in the bin is deleted. */
  emptyBin: false,
  /** A message is deleted with all that follow it. */
  deleteFollowing: false,
};
