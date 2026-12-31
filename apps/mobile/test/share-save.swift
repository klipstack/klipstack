import Foundation

// Run with pnpm test:share. Also check the system share sheet on iOS:
// 1. Share a new URL from Safari. After two seconds, Saved to Klipstack must still be visible.
// 2. Tap the background. Safari must be in front with the share sheet closed.
// 3. Share the same URL again. Check Already in Klipstack and swipe down to dismiss.
// 4. Share again and tap Read Now. Check that the reader opens the same article.
//    Repeat with Klipstack closed and with another article already open.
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
