import Foundation

struct SavedArticle: Equatable {
  let created: Bool
  let readerURL: URL?

  private struct Response: Decodable {
    struct Article: Decodable { let id: UUID }
    let article: Article
  }

  init(status: Int, body: Data) {
    created = status == 202
    // Keep the confirmation even if the response has no usable reader destination.
    let id = try? JSONDecoder().decode(Response.self, from: body).article.id
    readerURL = id.flatMap { URL(string: "klipstack://read/\($0.uuidString.lowercased())") }
  }
}
