import Foundation

// From apps/mobile: swiftc targets/share/SavedArticle.swift test/share-save.swift -o /tmp/test-share && /tmp/test-share
@main
struct ShareSaveTest {
  static func main() {
    let body = Data(#"{"article":{"id":"ed4b6b84-5698-49fd-9859-67d7cf835c44","title":"Example"}}"#.utf8)
    for status in [200, 202] {
      let result = SavedArticle(status: status, body: body)
      precondition(result.created == (status == 202))
      precondition(result.readerURL?.absoluteString == "klipstack://read/ed4b6b84-5698-49fd-9859-67d7cf835c44")
    }

    // A successful save still deserves confirmation if the server omits a usable ID.
    for response in ["{}", #"{"article":{"id":"../account"}}"#] {
      let result = SavedArticle(status: 202, body: Data(response.utf8))
      precondition(result.created && result.readerURL == nil)
    }
  }
}
